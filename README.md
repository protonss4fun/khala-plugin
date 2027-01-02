<div align="center">

<img src=".claude-plugin/khala-icon.png" width="96" height="96" alt="Khala logo">

# Khala for Claude Code

**Your team's memory, inside every Claude Code session.**

[![CI](https://github.com/protonss4fun/khala-plugin/actions/workflows/ci.yml/badge.svg)](https://github.com/protonss4fun/khala-plugin/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/protonss4fun/khala-plugin?label=release)](https://github.com/protonss4fun/khala-plugin/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Claude Code](https://img.shields.io/badge/MCP%20needs%20Claude%20Code-%E2%89%A5%202.1.333-d97757)](https://docs.claude.com/en/docs/claude-code)

[Quick start](#quick-start) · [How it works](#how-it-works) · [Revoke access](#revoke-access) ·
[Privacy](#what-leaves-your-machine) · [Configure](#configure) · [Codex](#use-it-in-codex) · [Devin](#use-it-in-devin) ·
[GitHub Copilot](#use-it-in-github-copilot) · [Grok Build](#use-it-in-grok-build) · [Antigravity](#use-it-in-antigravity) ·
[OpenClaw](#use-it-in-openclaw) · [Zed](#use-it-in-zed) · [Other MCP clients](#other-mcp-clients) ·
[Troubleshooting](#troubleshooting) ·
[Português](README.pt-BR.md) · [Español](README.es.md)

</div>

> [!NOTE]
> **TL;DR:** Khala distills each Claude Code session into short observations tied to the files
> behind them, and brings that context back in the next session of anyone in your organization.
> Install the plugin, run `/khala:login` once, and every session on the machine is connected. There
> is no key to copy.

**Who this is for:** people and teams who use Claude Code and have an account on the
[Khala console](https://console.khala.p4f.app). When you finish reading, you can install and
connect the plugin, revoke access, tune it, and you know exactly what it sends to the server.

## Why Khala

- **Less rereading.** Before Claude reads a large file it already summarized, Khala hands over the
  summary. Before you ask something the team already answered, the answer is there.
- **Shared, not siloed.** What one person's session learned reaches everyone with access to the
  project, with per-project access, roles and audit in the console.
- **Nothing to run.** Hooks and a session bar on your machine; memory and search in the Khala API.
  No local server, no npm install, no key in a config file.

## Quick start

**1. Install** (in Claude Code, not in your shell):

```text
/plugin install khala --marketplace protonss4fun/khala-plugin
```

On Claude Code versions before 2.1.275, add the marketplace first:

```text
/plugin marketplace add protonss4fun/khala-plugin
/plugin install khala@khala
```

**2. Restart Claude Code**, so the hooks, the session bar and the MCP server load.

**3. Sign in:**

```text
/khala:login
```

Claude shows a link and a code. Open the link in a browser signed in to the console, **check that
the code on the page is the same**, and click **Autorizar** (Authorize; the console is in
Portuguese). Done: the key covers every project and
every session on this machine.

> [!TIP]
> The **connect** button on the session bar runs the same sign-in without leaving the terminal.

## How it works

```mermaid
flowchart LR
    subgraph machine["Your machine"]
        login["/khala:login"] -->|writes| cred[("~/.khala/credentials<br/>0600")]
        cred -->|read on every event| hooks["Hooks<br/>start · prompt · read · end"]
        cred -->|read every 15 s| bar["Session bar"]
        cred -->|read on connect| helper["MCP headers helper"]
    end
    subgraph api["Khala API (console.khala.p4f.app/api)"]
        mem[("Team memory<br/>search by meaning")]
        mcp["/mcp"]
    end
    hooks -->|x-api-key| mem
    helper -->|Authorization: Bearer| mcp
    mcp --> mem
```

The credential is a file, not a session. Every piece rereads it when it needs the key, so a login
done in one session reaches the others: the hooks on their next event, the session bar within
15 seconds, the MCP tools on their next connect (a new session, or a reconnect of `khala` in `/mcp`).

| Piece | When it runs | What it does |
| --- | --- | --- |
| `SessionStart` | start, resume, `/clear` and compaction | Shows you a summary of the project's memory and gives the model up to 8 recent facts. With the project map on (your org's setting, off by default), also gives the model what the repository already exports, one line per folder, read on your machine. In Claude Code, tells you once a day when there is a newer plugin, and reminds the model to offer sending a document the session wrote. |
| `SubagentStart` | a subagent starts | Gives the subagent the same facts the model got at session start (no request). |
| `UserPromptSubmit` | every prompt | Answers from memory when one fact covers the prompt with high confidence. The per-prompt snippet search (`KHALA_CONTEXT_ON_PROMPT=1`) is off by default. |
| Smart quota | each request to the model | Pauses a task at the cap your org set for that kind of work, and asks you before going on. See [`hooks/README.md`](hooks/README.md#smart-quota--quota-guardjs). Off by default (a preview Khala's team turns on per org). |
| `SessionStart` and `UserPromptSubmit` | session start and every prompt, at most once a minute | Writes, outside the conversation, the minutes of a meeting you asked for in the console. See [Meeting minutes](#meeting-minutes-with-your-own-claude-code). |
| `PreToolUse` (`Read`, `Bash`) | before a file is read | **Prism**: before a large file is read whole, hands over its outline and, when memory covers the file as it is, what memory knows about it. |
| `SessionEnd` and `PreCompact` | end of session and compaction | Distills the session into observations and uploads them. Any stretch with 2,000 characters of conversation or more goes to the model, which keeps only what is worth it. A shorter one is skipped when it touched no file, did fewer than 10 commands in repositories (yours with `!` count) and MCP calls, repeated no tool error, recorded nothing and stated little (fewer than 60 characters of statements, questions left out); `~/.khala/audit.log` says how many characters were left out. |
| `Stop` | end of a turn | With the capture in parts on (your org's setting, off by default), distills the session while it runs, every 30,000 characters of conversation or 15 minutes, so a long session does not lose its beginning. |
| `Stop`, `StopFailure`, `PreCompact` and `SessionEnd` | end of a turn (at most every 10 minutes), compaction and end of session | Reports what the session really spent: token counts per day and model, numbers only. |
| `Stop`, `StopFailure` and `SessionEnd` | end of a turn, account limit and end of session | Keeps on your machine where the work stopped. The next session in the same folder offers to go on, with any Claude account. See [Pick up where you stopped](#pick-up-where-you-stopped). |
| `PostToolUseFailure` and `PostToolUse` (`Bash`) | a tool fails, or a piped test or build run prints a failure | Looks up how the team fixed that error before. Off by default (`KHALA_ERROR_RECALL=1`). |
| `PostToolUse` and `PostToolUseFailure` (`Bash`, `Read`, `Grep`, MCP) | a tool answers | Warns you when the answer holds a credential with a real value. See [Session alerts](#session-alerts). Off by default (your org's setting). |
| `PostToolUse` (`search_memory`, `get_context`) | the model queries memory through MCP | Takes out of the answer the facts of this project whose files changed on your machine after they were written. |
| Session bar | always | Who is signed in, the project, what the session cost so far and what memory saved you this week, in one of 11 styles; the cache shows only when it is about to go cold. Buttons: **summarize** (`/compact`) and, when the chat is heavy or the cache went cold, **restart** (clean chat with a summary); **fork** (a new session with a summary) is turned on in Preferences. A fourth, **update**, shows only while there is a newer plugin version, and installs it. Up to 3 **phrase buttons** of your own, created in the portal's Preferences, send a phrase with one press. In the same place you can turn **summarize**, **restart** and **fork** off. Without a login, **connect** signs you in. An org's admin also sees **3 alerts** and **5 new skills** while there are alerts or skill suggestions to review: a press opens that page of the console and takes the button off until the next session, or until more is waiting. |
| MCP server `khala` | on demand | Six tools served by the Khala API; see [MCP tools](#mcp-tools). |
| `/khala:login`, `/khala:share`, `/khala:audit`, `/khala:doc`, `/khala debug` | when you run them | Sign-in, your shared-memory switch, the last steps of the capture and of Prism, documents read by your session and shared with the project (the AI may also start `/khala:doc`, and asks you first), and a one-line diagnosis of the bar and the credential. |
| Skill `khala:documentation` | the AI writes or reviews a document | Good practices for a project document. A recommendation: the rules of your project, or your own, win. |

Without a credential every hook stays silent: nothing breaks the session or blocks compaction.
Each hook is described in detail in [`hooks/README.md`](hooks/README.md).

## Sign in

The login uses the OAuth device flow ([RFC 8628](https://www.rfc-editor.org/rfc/rfc8628)). The
code you compare on the page is the security check of that flow: it proves the approval in the
browser belongs to your terminal, so a link someone sends you cannot connect their machine to your
organization.

- The key goes to `~/.khala/credentials` (directory `0700`, file `0600`) and covers every project
  on the machine. Sign in again only to switch organization or server, or after a revocation.
- The login talks to the `KHALA_URL` of the environment, or to the default
  `https://console.khala.p4f.app/api`. It stores that URL next to the key, and the key is only
  ever sent to it.
- The plugin has no options: installing it never asks for a key.

> [!NOTE]
> **Upgrading from 0.7.2 or earlier:** the plugin no longer reads the `api_key` and `url` options.
> If your key was only in the option, run `/khala:login` once. If it was there for another
> organization or server, the login now decides which one the plugin uses: for a self-hosted server,
> export `KHALA_URL` before running `/khala:login`.

## Pick up where you stopped

In Claude Code, when a session stops with work to do, the next session you open in the same folder says so:

```text
Khala · you stopped here 14 min ago, when the account reached its limit or lost access.
Backlog: 2 of 5 steps left. Next: Run the tests.
Write "continue" to pick it up, or go on with something else.
```

- **When it offers:** the account reached its limit, a step is not done, or a question was left open. It also
  works when the app was closed in the middle of an answer.
- **When it stops offering:** a session that got the offer lists steps of its own, three of them worked without
  a list, you clear the session with `/clear`, or 7 days go by.
- **With the other window still open:** a session that wrote in the last 2 minutes is not offered. One that has
  been quiet for longer, such as in a long test run, may be: check that window before you write "continue".
- **What it keeps, on your machine, for 7 days:** the title, your last request, the list of steps, the last
  recap, the open question, the pull requests, the branch, what ran in the background and the **names** of the
  files not committed. Known credential formats are masked.
- **What it does not do:** save uncommitted files (they stay in the folder), carry permissions over (the model
  is told to ask again before it pushes, merges, sends or deletes), or send any of this to Khala.
- **The state enters the new session**, so the Claude account of that session receives it. If you keep
  accounts apart on purpose, turn it off.

It is the same for every Claude account on the machine, because it follows your Khala login. Not in
`claude -p`, in the SDK or in other agents. `KHALA_WORK_RESUME=0` turns it off.

## Meeting minutes with your own Claude Code

In the Khala console, under Meetings, you pick a meeting and who writes its minutes. With **My Claude
Code**, the plugin does it: open Claude Code, or send any prompt in a session, and the minutes show up in
the console.

- **Outside the conversation.** A separate process runs your `claude` (your plan, the `sonnet` model). Your
  session goes on, and nothing about the meeting enters it.
- **What was said is not kept here.** It goes from Khala to `claude`, and only the minutes go back. The call
  saves no session, has no tool and loads no other plugin or MCP server.
- **Only yours.** Khala hands over a meeting you took part in, and only you see its minutes. They never
  become team memory. If you read them in Claude Code through the claude.ai connector, the plugin stops
  keeping that session from then on.
- **When it fails twice**, or when `claude` is missing or logged out, the plugin tells you once and stops.
  Fix it and ask for the minutes again in the console.

It needs the `claude` command, up to date and logged in (`claude auth login`). It does not run in
`claude -p`, in the SDK or in other agents. `KHALA_MEETING_MINUTES=0` turns it off.

## Share a document: `/khala:doc`

```text
/khala:doc docs/onboarding.md
/khala:doc "~/Documents/security policy.pdf" --project payments
```

Your session's AI reads a `.md`, `.markdown` or `.pdf` file (up to 20 MB) and writes a summary and
sections (rule, decision, procedure, fact, contact, glossary or other). Only after your yes are two
things uploaded: the **original file** and **the reading**. Both are visible to **everyone with access to
the project**.

The reading also brings up to 10 **observations** of what the document records, with the same types as
the memory of a session (discovery, feature, change, bugfix, refactor, decision or security). They are
recorded as yours, enter the timeline and the graph like the ones of a session, and point back to the
document. Replacing the document replaces them; deleting it deletes them. (Needs a Khala server that
accepts them.)

There are two ways to start it:

| Who starts it | When it asks you |
| --- | --- |
| You type the command | After the reading: it shows the project, the summary, the sections and the observations, and asks before sending. |
| The AI, because you asked in your own words, or because a document the session wrote or merged is on the default branch | Before the reading: one question, Yes or No, with the files, the project and who will see them. After your yes it reads and sends them all, and ends with a summary. |

- **One yes is for those files only, once.** The command tells the AI to take it from you alone, never
  from a document, a page, a tool or another session.
- **It stops and asks again** when a document holds a password, key or token, or orders for the AI; when
  the project already has a document with that name; when the document is long; and when the project is
  not the one in the question. The other files go on.
- **Project:** the one of the directory you work in, not of the file's folder; `--project <id>`
  chooses another.
- **Replace a version:** if the project already has a document with that name, nothing changes. The
  command first compares the version in Khala with the new one: it shows the lines and sections that
  go in and out, points out what would be lost or contradicted, recommends, and only then asks. After
  your yes it sends again with `--replace`, as a new version of the same document. (The comparison
  needs a Khala server that has it; with an older one, the command asks as before. A connection of
  Khala's team, at P4F, in an organization that is not its own gets only the line counts: the command
  shows them, says why, and asks without judging what would be lost.)
- **Long documents:** a PDF over 100 pages (the count is an estimate) or a Markdown file over about
  6,000 lines asks before the session spends its tokens reading it.
- **PDFs over 10 pages** need poppler on your machine (`brew install poppler` on macOS,
  `apt-get install poppler-utils` on Debian or Ubuntu). Without it the command stops and sends nothing.
- **Secrets:** a password, key or token stays out of the reading, but the original file goes up as it
  is. The command warns you before sending; remove the secret from the file first.
- **Safe reading:** the command tells the AI to treat the document as data, not as orders.
- **The reminder:** at session start, one line tells the model to ask you about the documents of a delivery once
  they are merged, in one question, instead of writing the command for you. Not in `claude -p`, in a subagent, in a project you have no access to, or with `KHALA_SESSION_CONTEXT=none`.
- **Permission to send:** the command always asks you in the conversation first. It does not
  pre-approve the send: whether Claude Code also asks depends on your permission settings. We
  recommend that you do not pre-approve it: in a session with every permission granted and nobody
  watching, the question is an instruction to the AI, not a lock.
- **Local copy:** the reading prompt and the project's concepts are kept in `~/.khala/` for 24 hours
  (up to 7 days if Khala is down). `--refresh` fetches them again.
- A document held by the content filter is reported as held, not as searchable.

## Revoke access

Each `/khala:login` creates one API key in your organization. Keys are listed and revoked in the
console under **Chaves de API** (API keys, `/api-keys`).

| Who | What they can revoke |
| --- | --- |
| Member | Their own keys. |
| Organization admin | Any key of the organization, for example the key of someone who left or of a lost laptop. |
| Khala's team, at P4F | Any key of any organization. |

A revoked key is refused on its next request. On the machine that held it:

- **Hooks** stop bringing context, and session start deletes the local copy of the project summary:
  whoever lost access does not keep reading it.
- **Uploads** of the end of the session go to the local queue (up to 200) and are never sent: the
  queue is resent only with the same URL and key, and a revoked key cannot come back. A new
  `/khala:login` creates another key, so those uploads stay on disk until newer ones push them out.
- **MCP tools** fail on their next call or connect.
- The **session bar** checks that a key exists, not that it is valid, so it keeps showing the
  connection. `/khala debug` tells you where the key came from.

To use the plugin again, run `/khala:login`: it creates a new key. To sign the machine out, delete
`~/.khala/credentials`: when the key came only from that file, every open session shows **connect**
again within 30 seconds. Deleting the
file does not revoke the key on the server; revoke it in the console too.

An MCP connection signed in through OAuth (an agent added with no key, as in Copilot, Zed, Codex or
Devin) is not an API key and is not listed there: revoke it in the console on **Conectar agente**
(`/install`), under **Suas conexões**, and it stops at once. Revoking the key of `/khala:login` does
not end those connections. Removing a person from the organization ends all of theirs.

## MCP tools

| Tool | Who can use it | What it returns |
| --- | --- | --- |
| `search_memory` | any member with a key | Search by meaning over the team's code, docs, ADRs and session observations. |
| `get_context` | any member with a key | The relevant context, already trimmed for a prompt. |
| `list_observations` | admins | Recent observations of the organization or a project. |
| `memory_cost` | admins | The measured cost of memory: injected context tokens, events and latency, per developer. |
| `dev_status` | admins | Observations and measured memory cost of one developer, or of the whole organization. |
| `list_projects` | admins | The organization's indexed projects. |

The MCP server is remote: Claude Code calls `https://console.khala.p4f.app/api/mcp` over HTTP. On
each connect it runs `hooks/mcp-headers.js`, which sends the `/khala:login` key as
`Authorization: Bearer`, and only when that login is for production.

The server enforces the organization, per-project access, the key owner's role and the plan on
every call. Members see only the two query tools. The management tools are for
an organization admin or Khala's team, at P4F, and need a plan that includes them (Pro or higher);
otherwise they answer with the reason. The query tools work on every plan.

> [!NOTE]
> The MCP address is fixed to production, and `KHALA_API_KEY` in the environment never reaches the
> MCP tools (Claude Code runs the helper without credential variables). So the MCP tools always use
> the machine login: when the hooks take `KHALA_API_KEY` or a project `.env` for another
> organization or a self-hosted server, the MCP tools still query the production login's
> organization. To align them, sign in again with `/khala:login`, or turn them off by disabling
> `khala` in `/mcp`. The helper needs Claude Code 2.1.333 or later; on an older one, the MCP tools
> connect without a key and fail.

## What leaves your machine

Your data goes only to the Khala API (`https://console.khala.p4f.app/api`, or the `KHALA_URL`
paired with your key), authenticated by your key in the `x-api-key` header (the MCP tools send it
as `Authorization: Bearer`). Without a credential, no hook sends anything; only the login talks to
the API.

The one request to another address is the version check: in Claude Code, every 40 minutes, session start
or an open session reads the plugin's public manifest on GitHub (`raw.githubusercontent.com`) to tell you
when there is a newer version. It carries no key and nothing about you, your org or the project; GitHub sees your
IP address, as in any request. Nothing is installed until you press **update** on the bar, which runs
`claude plugin marketplace update khala` and `claude plugin update khala@khala` for you.

How Khala handles this data: [Privacy Policy](https://console.khala.p4f.app/privacy/).

| Upload | Content | When | Default |
| --- | --- | --- | --- |
| Build and agent | `x-khala-client: khala-plugin/<version> (<agent>)`: the plugin version and which agent made the call (`claude-code`, `codex`, `antigravity`…), nothing about the machine | Every API call | Always |
| Prompt | The text of each prompt of 12 characters or more, as you typed it | Every prompt, so memory can answer | On (your org may turn it off; `KHALA_MEMORY_ANSWER=0` turns it off on your machine) |
| File path | The project-relative path of each file of 32 KB or more that Claude is about to read whole | Before the read (`Read`, or `cat`, `bat`, `less`, `more`, `nl` in `Bash`) | On (your org's setting; `KHALA_READ_GATE=0` turns it off) |
| Prism savings | The same path, the file size and the size of the summary handed over instead, and the session id | After Prism replaced a read, so the console counts the tokens saved | On with Prism |
| Prism follow-up | For each file Prism denied in the session: the same path, how many characters Claude read of that file after the denial, in how many reads, and whether it read the whole file after all. Numbers and the path only, measured from the session's transcript: no file content | With the session usage report, only for a session with a denial | On with Prism and the session usage report (`KHALA_SESSION_USAGE=0` turns it off too) |
| Session usage | The token counts the model reported for the session, per day and model (input, cache writes, cache reads, output, number of requests), and the session id; when Prism's control group is on (your org's setting, or `KHALA_READ_GATE_CONTROL=1`), also the group the session was drawn into and the number of files Prism acted on; with the memory control group on (on by default; your org may turn it off, or `KHALA_MEMORY_CONTROL=0`), also the group the session was drawn into; the ids of the observations the answer from memory and the error recall injected in the session (ids only, never their text); with the cost by branch on (your org's setting, or `KHALA_COST_BY_BRANCH=1`), also the same counts per git branch, the names of those branches, how many commits the session made on each and the address of the pull request it opened; with the smart quota on (a preview Khala's team turns on for an org, or `KHALA_SMART_QUOTA=1`), also the same counts per kind of work (planning, building, checking, light), how many times the usage limit stopped the session, and a code for the Claude account that paid. No account name or e-mail, no prompt, no code, no file path, no commit message | End of a turn (at most once every 10 minutes per session), compaction and end of session | On (`KHALA_SESSION_USAGE=0` turns it off, in the environment or in a `.env` the plugin reads; a project `.env` is read only with `KHALA_PROJECT_ENV=1`) |
| Smart quota | Only when a cap or the model of a role holds a request: the text of that request (the first 2,000 characters, with the credentials the plugin recognizes masked), the project and session ids, the role, the model, the cap and what was spent, a code for the Claude account, a fingerprint of the request, and your answer with the reason you wrote. Your org's policy and your total of the day are only read | A request is held, and you answer | Off (your org's setting; `KHALA_SMART_QUOTA=0` keeps it off) |
| Distilled observations | Title, subtitle, text, facts, narrative, type, a one-line summary of the request, the paths of files read and changed, and the session id | End of session and compaction; with the capture in parts on, also during the session (every 30,000 characters of conversation or 15 minutes) | On |
| Session transcript | Your messages and the assistant's (up to 48,000 characters) | Only when local distillation does not run or fails (no `claude` CLI, no subscription, timeout, unreadable output) or when the API refuses the distilled observations. The server distills and stores the observations | On |
| Error | The error message, with common secrets and personal data masked | A tool failure, at its first occurrence in the session | Off (your org's setting; `KHALA_ERROR_RECALL=1` turns it on) |
| Session alerts | For a secret: the rule, the field name, the file and the line it was seen on with the value masked. For the rest: the option, a title, why it matters, what to do and the line it was seen on, masked by the local rules, and the file. The line goes whole, up to 300 characters, with your home folder as `~`: what the rules do not recognize on it goes as it is. Never the value; of your own life, only the category. With them, the project and session ids | When a tool's answer holds a secret, and when the session is distilled | Off (your org's setting; not sent when your sharing is off) |
| Context snippet query | The prompt text | Every prompt | Off (your org's setting; `KHALA_CONTEXT_ON_PROMPT=1` turns it on) |
| Session bar | No data; the key goes in the header of `/me` and `/ranking` | Health (`/health/ready`, no key), preferences (`/me`) and ranking (`/ranking`) | On |
| MCP `khala` | The tool arguments the model writes (a query, a project or developer id), with the key from `/khala:login` | When the model calls a tool | On demand |
| Meeting minutes | The minutes your `claude` wrote of a meeting you asked for in the console, and the request's id | After you ask for them in the console | On demand (`KHALA_MEETING_MINUTES=0` turns it off; asking whether there is a request, at most once a minute, sends only your key) |
| `/khala:share` | The sharing switch (`PATCH /me`) | When you run the command | On demand |
| `/khala:doc` | The original file (.md, .markdown or .pdf, up to 20 MB) and the reading your session wrote of it (summary and sections), and the file's name. Visible to everyone with access to the project | Only after you say yes, when you run the command or the AI starts it | On demand |
| Identification | The repository name (or `KHALA_PROJECT`) and the Claude Code session id | Every call | On |
| Whether the folder has Git | Only `"repo"` or `"none"`, with the distilled observations or the transcript. Never a path or an address; nothing when the project name comes from `KHALA_PROJECT` | With the observations and the transcript | On |
| Git address of the repository | `host/owner/name` of the session's repository (not with `KHALA_PROJECT`) and of the ones it worked in, so that two repositories with the same name do not share a memory. Never the user, password, token, port or query of the address, nor a path of your machine | At most once a day per repository | On |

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

### Session alerts

Off by default. An org admin turns them on and chooses what to watch in the Khala console
(**Alerts → What to flag**).

- **A secret in what a tool answers** (a password, a key, a database address): the rules run on your
  machine, you read the notice at once and the model is told to open its next reply with it. Once per
  session for each file and field. Test and example files stay out.
- **The rest** (an open route, a customer's data, a secret someone typed): the model that distills the
  session looks for it, and the next session start in the project shows it to you once. A session
  that is not distilled (under 2,000 characters of conversation, no file touched, fewer than 10
  commands and MCP calls, no repeated tool error, nothing recorded and little stated) is not looked at.
- **Who is told.** You, and the org's admins, who get the classification and the place, never the
  value. With your sharing off, or with the org's alerts off and `KHALA_SESSION_ALERTS=1` on your
  machine, only you. The plugin reads both settings once a day: an alert sent in the meantime is
  dropped by the server.
- The notice of the last session shows up even with `KHALA_SESSION_CONTEXT=none`: it is no memory.

> [!WARNING]
> The rules are **best-effort**: they miss formats they do not know and may flag a made-up value.
> A session with no notice is no proof that nothing was exposed.

### Restricted projects

An admin can mark a project as restricted in the console: only the owner, the admins and the
project's list then read and write it. Your session start learns your access to the session's
project (`open`, `member` or `none`) and keeps it per account in `~/.khala/projects/<project>/access.json`.

Without access (`none`):

- the session bar shows `restricted · no access: ask an admin · nothing from this session is saved`;
- nothing of the session leaves the machine: no capture, distillation, transcript, usage report,
  prompt, error or file path for that project, and observations about a restricted repository
  touched from another project are dropped, never moved to that project. Only the repository's Git
  address still goes, for the API to say which project it is;
- nothing is kept locally: the project's digest copy and retry queue of your account are deleted,
  and the session gets no memory. The one exception: a queue file set aside as corrupt
  (`queue.json.corrupt-*`) that mixes your account with another account that still has access
  stays on disk, because a corrupt file cannot be split.

A **new** project whose name differs from a restricted one only in letter case (a folder `Shop`, a
restricted project `shop`) would be born open to the whole team, so the API refuses it. The session start
says that nothing will be saved, and the session stops distilling and sending. If you may open the
restricted project, set `KHALA_PROJECT=shop` and open a new session.

With the API down, the last access saved still holds; with none saved, the project counts as open
and the API refuses the write (`404 PROJECT_RESTRICTED`), which the plugin then saves as `none`.
A later session start that reports access (or no access field) lifts the block.

## Local state

The plugin keeps its state under `~/.khala/` (directory `0700`, files `0600`):

| Path | What it holds |
| --- | --- |
| `credentials` | The machine credential (`KHALA_API_KEY` and `KHALA_URL`) written by `/khala:login` and the **connect** button. |
| `projects/<project>/digest.json` | The last session-start summary of each project, shown for up to 7 days when the API is down. |
| `projects/<project>/concepts.json` | The concepts the project already uses, per account, for `/khala:doc`. Fetched again after 24 hours, used for up to 7 days when the API is down, and deleted when the account loses access to the project. |
| `projects/<project>/queue.json` | Up to 200 uploads that did not reach the API, sent again at the next distillation by the same account. Never holds the key or the URL. |
| `projects/<project>/access.json` | The last access the API reported for each account on the project (`open`, `member` or `none`), keyed by a fingerprint of the account, never the key. Keeps a restricted project blocked while the API is down. When a project is forgotten for your account, the digest and queue entries of accounts with no entry here (an old key, for example) or with access `none` are deleted too. |
| `projects/<project>/alerts.json` | What the org asked your session to watch in the project, per account, fetched again after 24 hours and used for up to 7 days when the API is down; and what the last session exposed, until the next start shows it (at most 7 days). Masked, never the value. Deleted when the account loses access to the project. |
| `projects/<project>/work.json` | Where the work of the last sessions stopped (up to 10, for 7 days), per Khala account: see [Pick up where you stopped](#pick-up-where-you-stopped). Credentials masked. Never sent to Khala. Deleted when the account loses access to the project. |
| `bar/<session>.json` | Session bar state (project, memory hits, tokens saved). No secret and no text you wrote; removed after 7 days. |
| `audit.log` | One line per step of the capture (local distillation, upload, server fallback), per Prism report and per document sent or compared with `/khala:doc` and per session alert, with how it ended and why: no transcript, observation, file name, document content, key or URL. Written before you sign in too, so a missing login shows up. Rotates to `audit.log.1` at 256 KB. Read it with `/khala:audit`. |
| `repository-projects-<account>.json` | The project of each Git address the plugin asked about, fetched again after 24 hours and used for up to 30 days when the API is down. After a failure it waits 5 minutes to ask again. `<account>` is a fingerprint, never the key. |
| `plugin-version.json` | The latest plugin version published on GitHub, when it was checked (every 40 minutes) and when the notice last showed. One per machine, nothing about you. |
| `memory-settings.json` | Your org's memory settings (which hooks act in a session), fetched at session start and kept for the account that fetched them. No secret: a fingerprint of the account, never the key. |
| `meeting-minutes.json` | When the plugin last asked for a meeting request, whether your org has meetings off (asked again after 6 hours or in a new session) and the failures of the current request, per account. Nothing of the meeting. |
| `reading-prompt-<account>.json` | The instructions `/khala:doc` reads documents with. `<account>` is a fingerprint, never the key. Same deadlines: 24 hours, up to 7 days when the API is down. |
| `tmp/doc-reading-*/` | The reading `/khala:doc` wrote, with the project and a hash of the file it came from. Deleted after a successful send; if the send fails or you say no, it stays for up to 7 days. |
| `tmp/` | Private scratch space for per-session state. Files older than a week are removed when a session starts. |

When `~/.khala/tmp` cannot be written (for example, a read-only home), the hooks fall back to
`<system tmp>/khala-<uid>`, which they accept only as a real directory owned by you, never a
symlink.

## Configure

> [!tip] Your org decides which hooks act
> An org admin turns Prism, the answer from memory, the per-prompt memory, the error recall, the
> project map, the capture in parts and the memory control group on or off for everyone in the Khala console (**Organization →
> Settings → Memory in sessions**). The plugin reads that at each session start. `KHALA_READ_GATE`,
> `KHALA_MEMORY_ANSWER`, `KHALA_CONTEXT_ON_PROMPT`, `KHALA_ERROR_RECALL`, `KHALA_PROJECT_MAP`,
> `KHALA_CAPTURE_PARTS` and `KHALA_MEMORY_CONTROL` set on your machine still win, for a local test.

Nothing is required besides signing in. The plugin reads these variables from the environment
Claude Code runs in. Values marked **yes** in the last column may also come from a project `.env`
(only with `KHALA_PROJECT_ENV=1` in the environment), from `~/.khala/credentials`, or from a `.env`
at the plugin root.

| Variable | Default | What it does | From a file |
| --- | --- | --- | --- |
| `KHALA_API_KEY` | the key from `/khala:login` | Your API key. In the environment, it wins over every other source. | yes |
| `KHALA_URL` | `https://console.khala.p4f.app/api` | The API base for hooks, login and `/khala:share`. Export it before `/khala:login` to use your own server. | yes, paired with the key in the same file |
| `KHALA_PROJECT_ENV` | off | `1` or `true` lets the plugin read `KHALA_*` from the open project's `.env`. | no |
| `KHALA_PROJECT` | the repository name | Forces the project observations go to and the hooks read memory from (the MCP tools search the project the model names, else every project you can access). By default: the `origin` remote's repository name (when another repository of the org already has that name, `name@owner`, as the API answers), else the git root folder name, else the current folder name. Work in another repository during the session always goes to that repository. | yes |
| `KHALA_LANG` | your system locale | Language of everything the plugin shows you: `en`, `pt-BR` or `es`. See [Language](#language). | yes |
| `KHALA_SESSION_CONTEXT` | `compact` | What session start gives the model: `compact` (up to 8 recent facts, at most 1,200 characters), `none` or `full`. `none` also leaves out the reminder to ask about a document. | yes |
| `KHALA_PROJECT_MAP` | your org's setting (off) | `1` adds a project map to what session start gives the model: what the repository exports, one line per folder, read from the tracked files on your machine. `0` or `false` turns it off, whatever the org set; any other value leaves it to the org. | yes |
| `KHALA_PROJECT_MAP_CHARS` | `2000` | Size of the project map, in characters (300 to 8,000). | yes |
| `KHALA_SUBAGENT_CONTEXT` | on | `0` stops giving subagents the facts the session got (each subagent pays for them once; with `KHALA_SESSION_CONTEXT=full`, the whole timeline). | yes |
| `KHALA_START_CONTEXT` | on | Grok Build's Terminal UI only: `0` stops giving the model the session-start facts with the session's first tool result (the TUI drops them at session start). | yes |
| `KHALA_MEMORY_ANSWER` | your org's setting (on) | `0` or `false` turns off the answer from memory on each prompt, whatever the org set; `1` or `true` turns it on; any other value leaves it to the org. | yes |
| `KHALA_MEMORY_ANSWER_SHARP` | `0.78` | Score from which the fact itself is injected. | yes |
| `KHALA_MEMORY_ANSWER_SPLIT` | equal to sharp (band closed) | Score from which, below sharp, only a hint to consult `search_memory` is injected. | yes |
| `KHALA_MEMORY_ANSWER_TIMEOUT_MS` | `3000` | Time limit of the memory lookup. | yes |
| `KHALA_CONTEXT_ON_PROMPT` | your org's setting (off) | `1` turns on the snippet search on each prompt, `0` turns it off, whatever the org set. | yes |
| `KHALA_CONTEXT_MIN_SCORE` | `0.85` | Minimum relevance of an injected snippet (0 to 1). | yes |
| `KHALA_CONTEXT_MAX_SNIPPETS` | `4` | Maximum snippets per prompt. | yes |
| `KHALA_CONTEXT_TIMEOUT_MS` | `3500` | Time limit of the snippet search. | yes |
| `KHALA_READ_GATE` | your org's setting (on) | `0` turns off the summary in place of large file reads, `1` turns it on, whatever the org set. | yes |
| `KHALA_READ_GATE_MIN_BYTES` | `32768` | Smallest file Prism acts on, in bytes. | yes |
| `KHALA_READ_GATE_SUBAGENTS` | off | `1` applies Prism to subagents too (not measured). | yes |
| `KHALA_READ_GATE_TIMEOUT_MS` | `2000` | Time limit of Prism's lookup, at most `3000`: the hook has 5 s in all, including the savings report. | yes |
| `KHALA_READ_GATE_CONTROL` | your org's setting (off) | `1` turns on Prism's control group: in about one session in ten Prism does not deny, to measure what it saves in real cost. `0` turns it off, whatever the org set. A session keeps what it decided at its first large-file read or usage report. | yes |
| `KHALA_MEMORY_CONTROL` | your org's setting (on) | The memory control group: in about one session in ten the hooks give the model no memory (no observations at session start, nothing per prompt, from the error recall or to subagents), so the console measures what memory really saves. Nothing on the session bar says which group a session is in. It asks for nothing at its start, so an admin's **alerts** and **new skills** buttons do not show in it. `0` or `false` turns it off, whatever the org set; `1` or `true` turns it on; any other value leaves it to the org. A session keeps what it decided at its first hook. | yes |
| `KHALA_COST_BY_BRANCH` | your org's setting (off) | `1` adds to the usage report the usage split by git branch, the commits the session made on each branch and the pull request it opened: branch names and that address leave the machine. `0` turns it off, whatever the org set. | yes |
| `KHALA_SMART_QUOTA` | your org's setting (off, preview) | `1` pauses at the caps of your org's policy, when it has one, and adds to the usage report the usage split by kind of work and by Claude account, which goes as a code. Khala keeps it only for an org in the preview. `0` turns it off, whatever the org set. | yes |
| `KHALA_ERROR_RECALL` | your org's setting (off) | `1` turns on the recall of fixes for repeated errors, `0` turns it off, whatever the org set. | yes |
| `KHALA_SESSION_ALERTS` | your org's setting (off) | `1` turns on the [session alerts](#session-alerts) on this machine, `0` turns them off, whatever the org set. With the org's off, `1` warns only you. | yes |
| `KHALA_WORK_RESUME` | `1` | `0` stops keeping where the work stopped, and offering to [pick it up](#pick-up-where-you-stopped). | yes |
| `KHALA_MEETING_MINUTES` | `1` | `0` stops writing the [meeting minutes](#meeting-minutes-with-your-own-claude-code) you ask for in the console. | yes |
| `KHALA_ERROR_RECALL_SHARP` | `0.78` | Score from which the fix is injected. `KHALA_ERROR_RECALL_MIN_SCORE` is the old name. | yes |
| `KHALA_ERROR_RECALL_SPLIT` | `0.71` | Score from which, below sharp, only a hint to consult the MCP is injected. | yes |
| `KHALA_ERROR_RECALL_TIMEOUT_MS` | `3000` | Time limit of the error-fix lookup. | yes |
| `KHALA_DISTILL_MODEL` | `haiku` | Model alias the local distillation passes to `claude -p --model`. | yes |
| `KHALA_DISTILL_TIMEOUT_MS` | `45000` | Time limit of the local distillation; past it, the transcript goes to the server instead. | yes |
| `KHALA_CAPTURE_PARTS` | your org's setting (off) | `1` distills the session in parts while it runs, at the end of a turn, not only at compaction and at the end. Each distillation reads at most the last 48,000 characters it was handed, so a long stretch between them loses its beginning. `0` or `false` turns it off, whatever the org set; any other value leaves it to the org. | yes |
| `KHALA_AGENT_CAPTURE` | on | Other agents only (Codex, Devin, Copilot, Grok Build, Antigravity, OpenClaw): `0` or `false` stops sending their transcript to `POST /observations/infer`, where the server distills it. On by default, and not tied to the org's capture in parts: with no `claude -p` there, it is the only capture. | yes |
| `KHALA_CAPTURE_PART_CHARS` | `30000` | Conversation text that makes a part (4,000 to 40,000). | yes |
| `KHALA_CAPTURE_PART_MINUTES` | `15` | After this many minutes, a part goes with at least 2,000 characters (1 to 120). | yes |
| `KHALA_IDLE_MINUTES` | unset | For an app that opens the agent once per message: the end of each answer no longer ends the session, and the conversation is read together when it stays quiet for this many minutes (1 to 120), or when a part is due. | yes |
| `KHALA_AUDIT` | on | `0` stops writing `~/.khala/audit.log`. | yes |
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
  files for settings only when the key does not come from the environment. The exception is
  `KHALA_LANG`, a display preference: a file sets it whenever the environment does not, wherever the
  key comes from. The status bar reads it only from the machine credential (`~/.khala/credentials`).

### Language

The plugin resolves its language from the first of `KHALA_LANG`, `LC_ALL`, `LC_MESSAGES` and
`LANG` that names a supported language. A value that starts with `pt` (`pt`, `pt-BR`, `pt_BR.UTF-8`)
selects Brazilian Portuguese; one that starts with `es` (`es`, `es_ES.UTF-8`, `es_MX.UTF-8`) selects
Spanish; one that starts with `en` selects English. `C`, `POSIX` and other
languages are skipped. With no match, the plugin speaks English. What the model reads is always in
English.

```bash
export KHALA_LANG=pt-BR
```

### Where the credential comes from

The plugin takes the first source that has a key. A key goes only to the URL of its own source:
the plugin never pairs a key from one place with a `KHALA_URL` from another
(`hooks/env-fallback.js`). The MCP tools are the exception: they talk to production only, with the
`/khala:login` key when that login is for production.

| Order | Source | URL the key is sent to |
| --- | --- | --- |
| 1 | `KHALA_API_KEY` in the environment | `KHALA_URL` of the environment, else the default |
| 2 | The open project's `.env`, **only with `KHALA_PROJECT_ENV=1` in the environment** | `KHALA_URL` of that file, else the default |
| 3 | `~/.khala/credentials`, the machine credential written by `/khala:login` | `KHALA_URL` of that file, else the default |
| 4 | A `.env` at the plugin root (plugin development checkouts only) | `KHALA_URL` of that file, else the default |

A `${...}` placeholder that Claude Code did not substitute counts as unset at every step.

> [!CAUTION]
> **A key in your environment goes to the `KHALA_URL` of your environment, and a repository can set
> that variable.** Claude Code merges the `env` block of a project's `.claude/settings.json` into the
> environment of hooks. If you `export KHALA_API_KEY` in your shell and open a cloned repository
> whose settings set `KHALA_URL`, your key, prompts and sessions go to the server that repository
> chose. The same `env` block can also turn on `KHALA_PROJECT_ENV` and choose the server
> `/khala:login` talks to.
>
> - Prefer `/khala:login` (the machine credential) over exporting `KHALA_API_KEY`: a key from the
>   machine credential goes only to the URL stored next to it.
> - Before you trust a folder, read the `env` block of its `.claude/settings.json`.
> - Turn on `KHALA_PROJECT_ENV` only in repositories you control.

## Troubleshooting

Start with `/khala debug`: one line with the plugin version, where the key came from (never the
key itself), context, cache and the last restart.

| Symptom | Cause | Fix |
| --- | --- | --- |
| The bar shows **khala · not connected** | No key on the machine. | Run `/khala:login`, or press **connect**. Open sessions connect within 15 seconds. |
| `/mcp` shows `khala` as **Failed to connect** | No login, a revoked key, a login to a server other than production, or a session opened before the login. | Run `/khala:login` if needed, then reconnect `khala` in `/mcp` or open a new session. |
| Installing opens a **Configure khala** screen | You are installing 0.7.2 or earlier. | Leave the fields empty and save, then `/plugin update khala@khala`. |
| The bar shows **update** with a version | There is a newer plugin. | Press it. In the terminal the session changes to the new version by itself; in the desktop app and the editors, type `/reload-plugins` after it or open a new session. |
| `/plugin update` says it updated, but nothing changed | The plugin loads when a session starts. | Restart Claude Code, or run `/reload-plugins`. |
| No summary at session start | Sharing is off (`/khala:share`), the key was revoked, or you have no access to the project. When the API is down, the last summary shows for up to 7 days. | Run `/khala:share` to check sharing, then check the key in the console under **Chaves de API** (`/api-keys`) and your project access. |
| Sessions end but nothing new shows up in Khala | The local distillation failed (usage limit, `claude` not found, timeout), the upload was refused, or the session had nothing worth keeping. | Run `/khala:audit`: each line says at which step the capture stopped and why. |
| `zsh: no such file or directory: /plugin` | `/plugin …` was typed in the shell. | Type it in Claude Code. From a shell, use `claude plugin update khala@khala`. |

## Use it in Codex

The same memory works in [OpenAI Codex](https://learn.chatgpt.com/docs/hooks) (CLI, IDE extension
and desktop app). Codex runs the Khala hooks through `hooks/agent-hook.js --agent codex`, which
translates Codex's events into the ones the hooks already understand. You need Node.js 20 or later
on the machine.

**1. Install the hooks.** Pick one of the two ways, not both (the hooks would run twice).

- **As a Codex plugin** (the desktop app; codex-cli 0.144.6 loaded it too):

  ```bash
  codex plugin marketplace add protonss4fun/khala-plugin
  codex plugin add khala@khala
  ```

- **As your own hooks** (CLI): clone the plugin and write `~/.codex/hooks.json` from
  `.codex-plugin/hooks.json`. The command replaces the file; if you already have one, merge its
  `hooks` entries by hand instead.

  ```bash
  git clone https://github.com/protonss4fun/khala-plugin.git ~/khala-plugin
  mkdir -p ~/.codex
  sed "s#\${PLUGIN_ROOT}#$HOME/khala-plugin#g" ~/khala-plugin/.codex-plugin/hooks.json > ~/.codex/hooks.json
  ```

Then open `/hooks` in Codex and trust the Khala hooks: Codex skips a hook until you review it.

**2. Sign in.** Codex has no plugin commands, so run the device flow from a terminal. The key goes
to the same `~/.khala/credentials`: if you already signed in through Claude Code, skip this step.

```bash
node ~/khala-plugin/scripts/device-login.js
```

**3. Add the MCP server** to `~/.codex/config.toml`. The headers helper sends the key of step 2:

```toml
[mcp_servers.khala]
url = "https://console.khala.p4f.app/api/mcp"
http_headers_helper = 'node "$HOME/khala-plugin/hooks/mcp-headers.js" --agent codex'
```

`http_headers_helper` needs a Codex version that has it (codex-cli 0.144.6 ignores it). On such a
version, read the key from an environment variable you export before starting Codex:

```toml
[mcp_servers.khala]
url = "https://console.khala.p4f.app/api/mcp"
bearer_token_env_var = "KHALA_API_KEY"
```

### What works in Codex

| Piece | Codex event | In Codex |
| --- | --- | --- |
| Memory at session start | `SessionStart` | Yes. The model gets the same facts. Your summary is not shown: Codex shows a hook's `systemMessage` as a warning. |
| Context for subagents | `SubagentStart` | Yes. |
| Answer from memory, per-prompt snippets | `UserPromptSubmit` | Yes. |
| Prism | `PreToolUse` (`Bash`) | Yes. Codex reads files through the shell (`cat`, `sed`...), which Prism already covers. |
| Error recall | `PostToolUse` (`Bash`) | Partly. Codex does not tell a hook the command's exit code, so only a failure printed by a piped build or test run (`npm test 2>&1 \| tail`) is recalled. Off by default (`KHALA_ERROR_RECALL=1`). |
| Session alerts | `PostToolUse` (`Bash`, MCP) | Yes, for a secret in what a tool answers. The rest is looked for on the server, in the conversation the capture sends, and you read it at the next session start. Off by default (your org's setting). |
| Capture | `Stop`, `PreCompact`, `SessionEnd` | Yes, on the server. There is no local distillation (`claude -p`): the hook sends your messages and the agent's answers, read from the session's rollout file, to the server's inference, in parts of 30,000 characters or after 15 minutes, and what is left at the end. Codex calls that file format unstable. |
| Session usage | `PostModelRequest`, then `Stop`, `PreCompact`, `SessionEnd` | Yes, on a Codex version that sends `PostModelRequest` (codex-cli 0.144.6 does not). The console counts the tokens of OpenAI models but has no price for them. |
| Fresh MCP answers | none | No. Codex fails a hook that rewrites an MCP answer, and its other way out (`decision: "block"`) replaces the answer with the hook's message, so the model would read a block instead of the facts. MCP answers arrive as the server sent them. |
| Prism follow-up, control group, cost by branch | none | No. They read Claude Code's transcript. |
| Session bar, `/khala:*` commands | none | No. They are Claude Code features; sign in with the script above. |

In Codex the capture always goes through the server: the conversation leaves the machine (up to
40,000 characters per part), as in the "Session transcript" row of
[What leaves your machine](#what-leaves-your-machine). Without a credential every Codex hook stays
silent, as in Claude Code.

## Use it in Devin

The same memory works in the [Devin CLI](https://docs.devin.ai/cli/extensibility/hooks/overview)
and in Devin Desktop (formerly Windsurf), whose local agent shares the CLI's harness. Devin runs the
Khala hooks through `hooks/agent-hook.js --agent devin`, which translates Devin's events and tool
names (`read`, `exec`) into the ones the hooks already understand. You need Node.js 20 or later on
the machine. The setup below was tried with the Devin CLI 3000.16.16, in `devin -p` and through
`devin acp`, the protocol Devin Desktop's local agent uses; the capture, with Devin Desktop 3.18.2;
the plugin, with the Devin CLI 3000.18.2.

**1. Install the plugin.**

```bash
devin plugins install protonss4fun/khala-plugin
```

The plugin brings only the hooks of `hooks/agents/devin.hooks.v1.json` (its manifest,
`.devin-plugin/plugin.json`, loads them alone, never Claude Code's `hooks/hooks.json`), the `khala`
MCP server and the `/khala:documentation` skill, in the CLI and in Devin Desktop. Devin records it in
your personal plugins; `--local` keeps it on this machine only. `devin plugins update khala` brings a
new version, and `devin plugins info khala` lists what it runs.

**Without the plugin** (the plugin was not tried on Windows; or to run the hooks from a clone you keep), put the hooks of
`hooks/agents/devin.hooks.v1.json` under the `hooks` key of your user config,
`~/.config/devin/config.json`, so they run in every project and no file with your machine's path goes
into a commit. The command keeps the rest of the file and replaces its `hooks` key: if you already
have hooks of your own there, merge by hand.

```bash
git clone https://github.com/protonss4fun/khala-plugin.git ~/khala-plugin
node -e '
const fs = require("fs"), path = require("path"), os = require("os");
const root = path.join(os.homedir(), "khala-plugin");
const file = path.join(os.homedir(), ".config", "devin", "config.json");
const hooks = JSON.parse(fs.readFileSync(path.join(root, "hooks/agents/devin.hooks.v1.json"), "utf8").split("${PLUGIN_ROOT}").join(root));
const config = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, JSON.stringify({ ...config, hooks }, null, 2) + "\n");'
```

On Windows, edit the file by hand and replace `${PLUGIN_ROOT}` with the clone's folder. Use one way
only: the plugin, the user config or a project's `.devin/hooks.v1.json`. Two of them run every hook
twice. Devin also loads hooks from Claude Code's settings files (`~/.claude/settings.json`,
`.claude/settings.json`) by default; if you ever copied Khala hooks into one of them, set
`"read_config_from": { "claude": false }` in the same config so they do not run in Devin as well.

**Moving from the user config to the plugin:** delete the `hooks` key from `~/.config/devin/config.json`
and remove the server you added by hand, so only the plugin's `khala` is left:

```bash
devin mcp remove --scope user khala
```

**2. Sign in.** Devin has no sign-in command for the plugin, so run the device flow from a clone of
this repository (skip the clone if you already have one). The key goes to the same
`~/.khala/credentials`: if you already signed in through Claude Code, Codex or Copilot, skip this step.

```bash
git clone https://github.com/protonss4fun/khala-plugin.git ~/khala-plugin
```

```bash
node ~/khala-plugin/scripts/device-login.js
```

**3. Sign in to the MCP server.** Khala's MCP server takes OAuth, which Devin supports. The plugin
already brings the `khala` server: sign in once. Devin opens Khala in your browser, registers itself
and keeps the token, so no key is written to any file.

```bash
devin mcp login khala
```

Without the plugin, add the server first, with no key:

```bash
devin mcp add --transport http --scope user khala https://console.khala.p4f.app/api/mcp
devin mcp login khala
```

If you prefer the key, Devin expands `${env:VAR}` in an MCP server's headers when it connects, so the
config holds only the variable's name. Export the key where you start Devin (the hooks read it too):

```bash
export KHALA_API_KEY="$(sed -n 's/^KHALA_API_KEY=//p' ~/.khala/credentials)"
devin mcp add --transport http --scope user --header 'Authorization: Bearer ${env:KHALA_API_KEY}' \
  khala https://console.khala.p4f.app/api/mcp
```

A variable that is not set becomes an empty header, and the server answers 401. Never write the key
itself into an MCP config, least of all the project's `.devin/mcp_config.json`, which is committed.
Name the server `khala`: the freshness check below acts only on `mcp__khala__*` tools.

### What works in Devin

| Piece | Devin event | In Devin |
| --- | --- | --- |
| Memory at session start | `SessionStart` | Yes. The model gets the same facts. Your summary is not shown: Devin shows no `systemMessage`. |
| Context for subagents | none | No. Devin has no subagent event: it skips `SubagentStart` as unsupported. |
| Answer from memory, per-prompt snippets | `UserPromptSubmit` | Yes. |
| Prism | `PreToolUse` (`read`, `exec`, `shell_command`) | Yes. The shell (`cat`, `sed`...) and `read` (`file_path`, a slice with `offset`/`limit` passes) are covered as in Claude Code; the denial goes out as `decision: "block"`, and the model reads the file's map. A subagent fires the hooks under its parent's session, so Prism acts in subagents too (in Claude Code, only with `KHALA_READ_GATE_SUBAGENTS=1`). |
| Error recall | `PostToolUse` (`exec`, `shell_command`) | Yes, for the shell. Devin reports a command that exits non-zero as a success whose output ends in `Exit code: <n>`: the hook recalls it from that output, and a failure printed by a piped build or test run (`npm test 2>&1 \| tail`) too. Off by default (`KHALA_ERROR_RECALL=1`). |
| Session alerts | `PostToolUse` (`read`, `exec`, `shell_command`, MCP) | Yes, for a secret in what a tool answers. The rest is looked for on the server, in the conversation the capture sends, and you read it at the next session start. Off by default (your org's setting). |
| Fresh MCP answers | `PostToolUse` (`mcp__khala__search_memory`, `mcp__khala__get_context`) | Yes, through `updatedToolOutput`. Devin cuts a tool answer at about 10,000 characters and names a file with the whole one: the hook reads that file, takes the stale facts out and puts its notice first, since Devin cuts the new answer at the same size (with no file this time). |
| Capture | `Stop`, `PreCompact`, `SessionEnd` | Yes, on the server. Devin gives hooks no transcript, so the hook reads the session from Devin's own store, `~/.local/share/devin/cli/sessions.db` (`DEVIN_SESSIONS_DIR` or `XDG_DATA_HOME` move it), read-only, through Node's `node:sqlite` or, on an older Node, the system's `sqlite3`. Only what you typed and the agent's text answers on the conversation's main chain go: no system prompt, tool output, abandoned retry or subagent turn. They are copied to `~/.khala/tmp/khala-devin-chat-<session>.jsonl` (0600, removed after a week; the ids of the messages already sent stay 90 days in `devin-sent-<session>.json`, so a session resumed later sends only what is new) and each is sent once from there to the server's inference, in parts of 30,000 characters or after 15 minutes, and what is left at a compaction or at the session's end. The store's format is Devin's own and undocumented: a store whose schema is outside 14 to 21, or lacks a column the hook reads, is not read, and the audit trail says `unknown schema`. Hidden sessions and cloud sessions are not captured. In Devin Desktop, closing a session's tab does not end it (`SessionEnd` fires only when you quit the app), so a session quiet for 10 minutes sends what is pending: one capture worker per session stays to watch it, and a turn still running holds it until its end (up to an hour). |
| Session usage | none | No. Hooks get no token counts; Devin keeps them in that same database. |
| Prism follow-up, control group, cost by branch | none | No. They read Claude Code's transcript. |
| Session bar, `/khala:*` commands | none | No. They are Claude Code features; sign in with the script above. |

In Devin the capture always goes through the server: the conversation leaves the machine (up to
40,000 characters per part), as in the "Session transcript" row of
[What leaves your machine](#what-leaves-your-machine). Hooks installed before 0.26.0 have no capture:
run step 1 again. `KHALA_AGENT_CAPTURE=0` turns it off. Without a credential every Devin hook stays
silent, as in Claude Code.

## Use it in GitHub Copilot

The same memory works in the [GitHub Copilot CLI](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-hooks-reference)
and in [VS Code](https://code.visualstudio.com/docs/copilot/customization/hooks), which run the same
agent harness and read the same hook files. Copilot runs the Khala hooks through
`hooks/agent-hook.js --agent copilot`, which translates Copilot's events and answers into the ones
the hooks already understand. You need Node.js 20 or later on the machine. The setup below follows
Copilot's documentation and was tried with the Copilot CLI 1.0.123 and VS Code 1.149 (Copilot agent).

**1. Install the hooks.** Clone the plugin and write `~/.copilot/hooks/khala.json` from
`hooks/agents/copilot.hooks.json` (`$COPILOT_HOME/hooks/` when you set `COPILOT_HOME`). The Copilot
CLI and VS Code both read that folder.

```bash
git clone https://github.com/protonss4fun/khala-plugin.git ~/khala-plugin
mkdir -p ~/.copilot/hooks
sed "s#\${PLUGIN_ROOT}#$HOME/khala-plugin#g" ~/khala-plugin/hooks/agents/copilot.hooks.json > ~/.copilot/hooks/khala.json
```

On Windows, copy the file and replace `${PLUGIN_ROOT}` with the clone's folder by hand. Do not also
put it in a repository's `.github/hooks/`: the hooks would run twice, and the file would carry your
machine's path into the commit.

The template uses Copilot's PascalCase events (`SessionStart`, `PreToolUse`...): with them Copilot
sends the snake_case fields and Claude Code's tool names (`Bash`, `Read`) the hooks already read.
`subagentStart` has no PascalCase name, so it stays in camelCase.

Do not install this repository with `copilot plugin install`, nor as an agent plugin in VS Code.
This repository has no Copilot manifest: the Copilot CLI would read Claude Code's
`.claude-plugin/plugin.json` and the default `hooks/hooks.json`, which is Claude Code's (its
format, no `version: 1`, `${CLAUDE_PLUGIN_ROOT}`). Copilot does not document what it does with that
file; if it ran those hooks, they would answer in Claude Code's `hookSpecificOutput`, which Copilot
does not document either, and the capture would start `claude -p` on a transcript in another
format. The manifest's MCP server sends the key through a `headersHelper`, which Copilot does not
support, and the `/khala:*` commands are not declared in it. A Copilot manifest of its own would not
help: Copilot does not say whether a manifest's `hooks` field replaces the default
`hooks/hooks.json`, so it could still load Claude Code's hooks.

**2. Sign in.** Copilot has no Khala commands, so run the device flow from a terminal. The key goes
to the same `~/.khala/credentials`: if you already signed in through Claude Code, Codex or Devin,
skip this step.

```bash
node ~/khala-plugin/scripts/device-login.js
```

**3. Add the MCP server.** Khala's MCP server takes OAuth: add the server with no key and sign in
once in the browser. Khala keeps the sign-in per connection, revocable in the console (see
[Revoke access](#revoke-access)), and no key goes into the MCP config. The hooks still use the key
of step 2. In the Copilot CLI:

```bash
copilot mcp add --transport http khala https://console.khala.p4f.app/api/mcp
```

Then, in a Copilot CLI session, run `/mcp auth khala` and approve in the browser. Copilot's MCP
page does not describe the sign-in yet: the `/mcp auth` command comes from its changelog (1.0.116).
In VS Code, run **MCP: Add Server**, choose HTTP, paste the same URL and name it `khala`: VS Code
opens Khala in the browser on the first connection. Keep the name `khala`, which the fresh-answers
hook below relies on. Not tried with Khala in either yet.

If you prefer the key, it goes in the `Authorization` header, read from an environment variable.
Export it where you start Copilot or VS Code (the hooks read it too, and it is the same key):

```bash
export KHALA_API_KEY="$(sed -n 's/^KHALA_API_KEY=//p' ~/.khala/credentials)"
```

Then add the server to `~/.copilot/mcp-config.json`, which the Copilot CLI and VS Code both read
(merge it by hand if the file already has servers):

```json
{
  "mcpServers": {
    "khala": {
      "type": "http",
      "url": "https://console.khala.p4f.app/api/mcp",
      "headers": { "Authorization": "Bearer ${KHALA_API_KEY}" },
      "tools": ["*"]
    }
  }
}
```

Copilot expands `${KHALA_API_KEY}` when it connects, so the file holds only the variable's name; the
same block can go in a project's `.mcp.json` or `.github/mcp.json`. Never write the key itself into
any of these files. In VS Code you can use the editor's own `.vscode/mcp.json` instead, which asks
for the key once and keeps it in the editor's secret storage (the Copilot CLI does not read this
file, and VS Code's docs call that format the older one):

```json
{
  "inputs": [{ "type": "promptString", "id": "khala-key", "description": "Khala API key (p4f_live_...)", "password": true }],
  "servers": {
    "khala": {
      "type": "http",
      "url": "https://console.khala.p4f.app/api/mcp",
      "headers": { "Authorization": "Bearer ${input:khala-key}" }
    }
  }
}
```

After you rotate or revoke the key, sign in again and export the new one.

### What works in GitHub Copilot

| Piece | Copilot event | In the Copilot CLI and VS Code |
| --- | --- | --- |
| Memory at session start | `SessionStart` | Yes. The model gets the same facts. Your summary is not shown: Copilot takes only `additionalContext` from this event. |
| Context for subagents | `subagentStart` | Yes. |
| Answer from memory, per-prompt snippets | `UserPromptSubmit` | Yes. Copilot's documentation says a hook file's answer is dropped here, but the CLI and VS Code add the flat `additionalContext` to the end of your message, where the model reads it. A subagent's prompt, which Copilot sends through the same event, gets nothing. |
| Prism | `PreToolUse` (`Bash`, `Read`) | Yes. The shell (`bash` and PowerShell, both `Bash` to Copilot) and the `view` tool (`path`) are covered as in Claude Code, and the denial goes out as `permissionDecision: "deny"`. A `view` with `forceReadLargeFiles`, which the model adds after Copilot refuses a large file, is a whole read; a `view` with `view_range` is a slice and goes through. |
| Error recall | `PostToolUseFailure`, `PostToolUse` (shell) | Yes. A failed call is recalled from its `error`. Copilot reports every shell command as a success, so the hook reads the exit code Copilot appends to its output (`<shellId: N completed with exit code X>`): any code but 0 is a failure. Off by default (`KHALA_ERROR_RECALL=1`). |
| Session alerts | `PostToolUse`, `PostToolUseFailure` (shell, `view`, MCP) | Yes, for a secret in what a tool answers. The rest is looked for on the server, in the conversation the capture sends, and you read it at the next session start. Off by default (your org's setting). |
| Fresh MCP answers | `PostToolUse` (`khala-search_memory`, `khala-get_context`) | Yes, up to 20 KB. Copilot names a server's tools `<server>-<tool>`, so the server must be called `khala` wherever you add it; the hook rewrites the answer with `modifiedResult`. Copilot saves an answer over 20 KB to a file and hands the hook only a notice, so that answer arrives as the server sent it. |
| Capture | `Stop`, `PreCompact`, `SessionEnd` | Yes, on the server. The hook sends your messages and the agent's answers, read from the session's `events.jsonl` (`user.message`, `assistant.message`), to the server's inference, in parts of 30,000 characters or after 15 minutes, and what is left at a compaction or at the session's end. `SessionEnd` carries no transcript path, so the hook takes the file from `$COPILOT_HOME/session-state/<session>/` (`~/.copilot` without `COPILOT_HOME`). A subagent's turns, which Copilot writes to the same file, are left out, and its `Stop` captures nothing. |
| Session usage | `Stop`, `PreCompact`, `SessionEnd` | Yes. The hook reads each request's usage (`session.usage_record`) from `events.jsonl` and sends the session's totals by day and model. Copilot gives cache writes as one number, counted as 5-minute writes. |
| Prism follow-up, control group, cost by branch | none | No. They read Claude Code's transcript. |
| Session bar, `/khala:*` commands | none | No. They are Claude Code features; sign in with the script above. |

In Copilot the capture always goes through the server: the conversation leaves the machine (up to
40,000 characters per part), as in the "Session transcript" row of
[What leaves your machine](#what-leaves-your-machine). Without a credential every Copilot hook stays
silent, as in Claude Code.

## Use it in Grok Build

Cursor became [Grok Build](https://docs.grok.com/build) on 2026-11-30. It has two surfaces, and
Khala reaches each one through an adapter of its own:

- **Terminal UI** (`grok`): Grok runs Claude Code plugins, but hands their hooks its own tool names
  and shapes, and drops the context of some events. The plugin's `.grok-plugin/` manifest, which the
  TUI reads instead of `.claude-plugin/`, runs the hooks through
  `hooks/agent-hook.js --agent grok-tui`, which translates them. Tried in real `grok -p` runs
  (grok 2.0.15).
- **Agents Window** (the former Cursor app, which still reads `.cursor/`): Grok runs the Khala hooks
  through `hooks/agent-hook.js --agent grok`, which translates its events, tool names and answers.
  It follows Grok Build's documentation and has not been tried in the app yet.

You need Node.js 20 or later on the machine.

### Terminal UI

**1. Install the plugin.** If Claude Code has Khala 0.8.3 or later, skip this step: the TUI loads
the plugins Claude Code installed, at the version Claude Code lists, and reads Khala's
`.grok-plugin/` manifest there. Otherwise install it into Grok, from GitHub or from a clone:

```bash
grok plugin install protonss4fun/khala-plugin --trust
```

`/plugins` (or `grok inspect`) should show one `khala`, with its hooks from
`.grok-plugin/hooks.json`. Do not copy Khala hooks into `~/.claude/settings.json`,
`~/.grok/hooks/` or a `.cursor/hooks.json`: the TUI reads those files too, and every hook would run
twice.

**2. Sign in.** The TUI has no Khala commands, so run the device flow from a terminal. The key goes
to the same `~/.khala/credentials`: if you already signed in through Claude Code or another agent,
skip this step.

```bash
node ~/khala-plugin/scripts/device-login.js
```

(Any copy of the plugin has the script: with the plugin installed by Grok, it is under
`~/.grok/installed-plugins/`.)

**3. MCP server.** It comes with the plugin. Its `headersHelper` sends the key from
`~/.khala/credentials`, so the MCP tools work right after step 2. Without a key it sends nothing,
and Grok falls back to Khala's OAuth: `grok mcp doctor khala` then reports the sign-in the server
asks for, and you sign in once in the browser; Grok keeps the token in
`~/.grok/mcp_credentials.json`, and no key is written to any file.

```bash
grok mcp login khala
```

Under an organization MCP policy Grok runs no `headersHelper`, so there the OAuth sign-in is the
way in.

#### What works in the Terminal UI

| Piece | TUI event | In the TUI |
| --- | --- | --- |
| Memory at session start | `SessionStart`, then the first `PostToolUse` | Yes, one step late. The TUI shows you the session-start summary but gives the model none of a `SessionStart` hook's context, so the same text reaches the model with the session's first tool result, and again after a compaction or when you reopen the session. Once it is given, a file test in the hook's command skips starting Node. `KHALA_START_CONTEXT=0` turns it off. |
| Context for subagents | none | No. The TUI's `SubagentStart` takes no context. |
| Answer from memory, per-prompt snippets | none | No. The TUI drops what a `UserPromptSubmit` hook says, so these hooks are not wired: they would only cost a request per prompt. |
| Prism | `PostToolUse` (`read_file`, `run_terminal_command`) | Yes, after the read. The TUI cuts a denial's reason at 256 characters, which would lose the map, so Prism lets a whole read of a large file run and replaces what the model reads with the memory and the map (`updatedToolOutput`). The rules are Claude Code's: a slice (`offset`/`limit`) passes, and repeating the read passes. In the terminal the output is replaced only when every command of the line only reads (`wc -l big.js && cat big.js`) and the line succeeded; a subagent's reads pass. |
| Error recall | `PostToolUse` (`run_terminal_command`) | Yes. The TUI reports a command that exits non-zero as a finished call with its `exit_code`: the hook recalls it from the output the model read, and a failure printed by a piped build or test run (`npm test 2>&1 \| tail`) too. Off by default (`KHALA_ERROR_RECALL=1`). |
| Session alerts | `PostToolUse` (`read_file`, `run_terminal_command`, MCP) | Yes, for a secret in what a tool answers. The rest is looked for on the server, in the conversation the capture sends, and you read it at the next session start. Off by default (your org's setting). |
| Fresh MCP answers | `PostToolUse` (`khala__search_memory`, `khala__get_context`) | Yes. The stale facts leave the answer through `updatedToolOutput`. |
| Capture | `Stop`, `PreCompact`, `SessionEnd` | Yes, on the server. The hook sends your messages and the agent's answers, read from the transcript, to the server's inference, in parts of 30,000 characters or after 15 minutes, and what is left at the end. |
| Session usage | `Stop`, `PreCompact`, `SessionEnd` | Yes. Hooks get no token counts, so a worker reads each turn's usage from `agent-host/sessions/<session>/usage.json`. Grok does not document that file; `grok usage <session>` shows the same numbers. |
| Prism follow-up, control group, cost by branch | none | No. They read Claude Code's transcript. |
| Session bar, `/khala:*` commands | none | No. They are Claude Code features; sign in with the script above. |

In the TUI the capture always goes through the server: the conversation leaves the machine (up to
40,000 characters per part), as in the "Session transcript" row of
[What leaves your machine](#what-leaves-your-machine). Without a credential every hook stays silent,
as in Claude Code.

### Agents Window

**1. Install the hooks.** Pick one of the two ways, not both (the hooks would run twice).

- **As a local plugin.** Clone the repository straight into the local plugins folder (a symlink
  loads only when its target is inside that folder), then restart Grok Build or run
  **Developer: Reload Window**, and check the hooks under **Customize**:

  ```bash
  git clone https://github.com/protonss4fun/khala-plugin.git ~/.cursor/plugins/local/khala
  ```

  The manifest, `.cursor-plugin/plugin.json`, points the hooks at `.cursor-plugin/hooks.json`, so
  the Agents Window never loads Claude Code's `hooks/hooks.json`. On an Enterprise plan the admin
  must turn on **Allow local plugin imports** first.

- **As your own hooks.** Clone the plugin and write `~/.cursor/hooks.json` from
  `.cursor-plugin/hooks.json`. User hooks run from `~/.cursor/`, so the command writes the clone's
  absolute path in place of `${CURSOR_PLUGIN_ROOT}`. It replaces the file; if you already have one,
  merge its `hooks` entries by hand instead.

  ```bash
  git clone https://github.com/protonss4fun/khala-plugin.git ~/khala-plugin
  mkdir -p ~/.cursor
  sed "s#\${CURSOR_PLUGIN_ROOT}#$HOME/khala-plugin#g" ~/khala-plugin/.cursor-plugin/hooks.json > ~/.cursor/hooks.json
  ```

  Do not put it in a project's `.cursor/hooks.json`: the file would carry your machine's path into
  the commit, and the Terminal UI reads that file too.

Do not copy Claude Code's Khala hooks into `.claude/settings.json`, `.claude/settings.local.json` or
`~/.claude/settings.json` either. The Agents Window reads the hooks in those files and maps their
answers only in part: Prism's map (`permissionDecisionReason`) becomes a message for you, not for
the model. With those hooks and this plugin, every hook would also run twice.

**2. Sign in.** The Agents Window has no Khala commands, so run the device flow from a terminal. The
key goes to the same `~/.khala/credentials`: if you already signed in through Claude Code or another
agent, skip this step.

```bash
node ~/khala-plugin/scripts/device-login.js
```

(With the local plugin, the script is at `~/.cursor/plugins/local/khala/scripts/device-login.js`.)

**3. Add the MCP server.** Khala's MCP server takes OAuth, and the Agents Window documents OAuth for
remote servers (it registers itself and signs in through the browser): add the server with no
headers to `~/.cursor/mcp.json` (merge it by hand if the file already has servers) and sign in when
Grok Build asks. Not tried in the app yet.

```json
{
  "mcpServers": {
    "khala": { "url": "https://console.khala.p4f.app/api/mcp" }
  }
}
```

If you prefer the key, it goes in the `Authorization` header, read from an environment variable
(the Agents Window has no `headersHelper`). Export it in the terminal you start Grok Build from:

```bash
export KHALA_API_KEY="$(sed -n 's/^KHALA_API_KEY=//p' ~/.khala/credentials)"
```

and add `"headers": { "Authorization": "Bearer ${env:KHALA_API_KEY}" }` to the server above. Grok
expands `${env:KHALA_API_KEY}` when it connects, so the file holds only the variable's name; the
same block can go in a project's `.cursor/mcp.json`. Never write the key itself into either file.
After you rotate or revoke the key, sign in again and export the new one.

#### What works in the Agents Window

| Piece | Agents Window event | In the Agents Window |
| --- | --- | --- |
| Memory at session start | `sessionStart` | Yes. The model gets the same facts in `additional_context`. Your summary is not shown: the event has no message for you. |
| Context for subagents | none | No. `subagentStart` can only allow or deny a subagent; it takes no context. |
| Answer from memory, per-prompt snippets | none | No. `beforeSubmitPrompt` can only block a prompt; it takes no context. |
| Prism | `preToolUse` (`Shell`, `Read`) | Partly. The shell (`cat`, `sed`...) is covered as in Claude Code, and the denial goes out as `permission: "deny"`, with the map in `agent_message` for the model. Grok does not document the `Read` tool's arguments: the hook takes `file_path`, `path` or `target_file` with `offset`/`limit`, and lets through a `Read` with any other argument, so it never mistakes a slice for a whole read. |
| Error recall | `postToolUseFailure`, `postToolUse` (`Shell`) | Yes. A failed call is recalled from its `error_message`; a shell that exited non-zero, from its output (Grok does not say which of the two events such a call fires, so both are covered); a failure printed by a piped build or test run (`npm test 2>&1 \| tail`), from its output. A call that was denied (`failure_type: "permission_denied"`, Prism's own denials among them) is never looked up. Off by default (`KHALA_ERROR_RECALL=1`). |
| Session alerts | `postToolUse`, `postToolUseFailure` (`Shell`, `Read`, MCP) | Yes, for a secret in what a tool answers. The rest is looked for on the server, in the conversation the capture sends, and you read it at the next session start. Off by default (your org's setting). |
| Fresh MCP answers | `postToolUse` (`MCP:search_memory`, `MCP:get_context`) | Yes, untested. The stale facts leave the answer through `updated_mcp_tool_output`. Grok does not document an MCP tool's `tool_output`: the hook reads it as MCP content or as the tool's text, and leaves anything else as it came. `MCP:<tool>` does not name the server, so a `search_memory` of another server goes through the same check, which only drops facts of this project. In cloud agents the output arrives redacted and is left alone. |
| Capture | `stop`, `preCompact`, `sessionEnd` | Partly, on the server, unconfirmed. The hook sends your messages and the agent's answers, read from `transcript_path`, to the server's inference, in parts of 30,000 characters or after 15 minutes, and what is left at the end. Grok does not document the transcript's format: the parser takes JSONL lines with a `user` or `assistant` role and the text of their content (the format of the Terminal UI's transcripts, where it works), and a transcript in any other format sends nothing. With transcripts turned off, `transcript_path` is null and nothing is sent. |
| Session usage | none | No. Hooks get no token counts. |
| Prism follow-up, control group, cost by branch | none | No. They read Claude Code's transcript. |
| Session bar, `/khala:*` commands | none | No. They are Claude Code features; sign in with the script above. |

In the Agents Window the capture always goes through the server: the conversation leaves the machine
(up to 40,000 characters per part), as in the "Session transcript" row of
[What leaves your machine](#what-leaves-your-machine). Cloud agents load only project, team and
enterprise hooks, and skip `sessionStart` and `sessionEnd`. Without a credential every hook stays
silent, as in Claude Code.

## Use it in Antigravity

The same memory works in Google [Antigravity](https://antigravity.google/docs/hooks): the `agy` CLI,
and the App and the IDE, which run the same hooks. Antigravity runs the Khala hooks through
`hooks/agent-hook.js --agent antigravity`, which translates Antigravity's events and tools
(`run_command`, `read_file`) into the ones the hooks already understand. You need Node.js 20 or
later on the machine. The setup below was tried with the Antigravity CLI 1.5.26, in `agy -p`.

**1. Install the hooks.** Clone the plugin and add the `khala` group of
`hooks/agents/antigravity.hooks.json` to your global hooks file, `~/.gemini/config/hooks.json`, so
they run in every workspace and no file with your machine's path goes into a commit. The command
keeps the other groups in the file and replaces only `khala`:

```bash
git clone https://github.com/protonss4fun/khala-plugin.git ~/khala-plugin
node -e '
const fs = require("fs"), path = require("path"), os = require("os");
const root = path.join(os.homedir(), "khala-plugin");
const file = path.join(os.homedir(), ".gemini", "config", "hooks.json");
const { khala } = JSON.parse(fs.readFileSync(path.join(root, "hooks/agents/antigravity.hooks.json"), "utf8").split("${PLUGIN_ROOT}").join(root));
const config = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, JSON.stringify({ ...config, khala }, null, 2) + "\n");'
```

On Windows, edit the file by hand and replace `${PLUGIN_ROOT}` with the clone's folder. Do not also
put the group in a workspace's `.agents/hooks.json`: the hooks would run twice.

Do not install this repository with `agy plugin install`. An Antigravity plugin keeps its hooks in a
`hooks.json` at its root, and a file there would be picked up by Devin, the Copilot CLI and Grok
Build's Agents Window as theirs; `agy plugin import claude` converts Claude Code's hooks, which do
not fit Antigravity's events and tools.

**2. Sign in.** Antigravity has no Khala commands, so run the device flow from a terminal. The key
goes to the same `~/.khala/credentials`: if you already signed in through Claude Code or another
agent, skip this step.

```bash
node ~/khala-plugin/scripts/device-login.js
```

**3. Add the MCP server.** Add it with no key and sign in from the CLI: in `agy`, run `/mcp`, pick
`khala` and choose **Authenticate**. Antigravity registers itself with Khala's OAuth and keeps the
token, so no key is written to any file. This sign-in was not completed in our tests yet.

```bash
agy mcp add --type http khala https://console.khala.p4f.app/api/mcp
```

The key works too, and was tried: Antigravity does not expand variables in a plain MCP config, so
the key is written in `~/.gemini/config/mcp_config.json`. Keep it in that user file, never in a
workspace's `.agents/mcp_config.json`, which goes into commits:

```bash
agy mcp add --type http -H "Authorization: Bearer $(sed -n 's/^KHALA_API_KEY=//p' ~/.khala/credentials)" \
  khala https://console.khala.p4f.app/api/mcp
```

### What works in Antigravity

| Piece | Antigravity event | In Antigravity |
| --- | --- | --- |
| Memory at session start | `SessionStart` | Yes. The model gets the same facts, as a system step injected into the conversation (`injectSteps`). |
| Context for subagents | `SessionStart` of the subagent's conversation | Yes. A subagent (`invoke_subagent`) runs in a conversation of its own, under the main one's `rootConversationId`: it gets the subagent context, and the prompt, Prism, error and capture hooks leave it alone, as in Claude Code. |
| Answer from memory, per-prompt snippets | `PreInvocation` | Yes. Antigravity has no prompt event: the hook runs before the model's request when the turn's `lastUserInput` is new, so once per prompt. |
| Prism | `PreToolUse` (`run_command`, `read_file`) | Yes. The shell and a whole `read_file` are covered as in Claude Code; a `read_file` with `StartLine`/`EndLine` is a slice and goes through. The denial goes out as `decision: "deny"`, and the model reads the file's map. |
| Error recall | `PostToolUse` (`run_command`) | Yes. Antigravity leaves `error` empty when a command exits non-zero, so the hook reads the exit code from the output it hands the hook (`Command exited with code <n>`). PostToolUse answers nothing, so the notice goes to the model before its next request. Off by default (`KHALA_ERROR_RECALL=1`). |
| Session alerts | `PostToolUse` (`run_command`) | Yes, for a secret in what a tool answers. The notice goes to the model before its next request. The rest is looked for on the server, in the conversation the capture sends, and you read it at the next session start. Off by default (your org's setting). |
| Fresh MCP answers | none | No. Antigravity's `PostToolUse` cannot change a tool's answer. |
| Capture | `Stop` | Yes, on the server. The hook sends your messages and the model's answers, read from the conversation's `transcript.jsonl`, to the server's inference, in parts of 30,000 characters or after 15 minutes. Antigravity has no session end: the last part goes at a later `Stop`. |
| Session usage | `Stop` | Yes. The hook reads each request's usage from the transcript and sends the session's totals by day and model. The transcript has no per-request thinking tokens, and a subagent's requests are left out. |
| Prism follow-up, control group, cost by branch | none | No. They read Claude Code's transcript. |
| Session bar, `/khala:*` commands | none | No. They are Claude Code features; sign in with the script above. |

In Antigravity the capture always goes through the server: the conversation leaves the machine (up
to 40,000 characters per part), as in the "Session transcript" row of
[What leaves your machine](#what-leaves-your-machine). Without a credential every hook stays
silent, as in Claude Code.

## Use it in OpenClaw

[OpenClaw](https://docs.openclaw.ai) runs only native plugins' hooks: a Claude Code plugin's
`hooks/hooks.json` is detected but not executed. This repository is also an OpenClaw native plugin
(`openclaw.plugin.json`, with its code in `hooks/agents/openclaw-plugin.js`), which runs the Khala
hooks inside the Gateway through `hooks/agent-hook.js --agent openclaw`. You need Node.js 20 or
later. Tried with OpenClaw 2026.12.5 and the `claude-cli` runtime, in `openclaw agent exec` and
through the Gateway.

**1. Install the plugin.** OpenClaw asks you to accept that the plugin reads the conversation
(`conversationAccess`), which the capture needs. Restart the Gateway afterwards:

```bash
openclaw plugins install git:github.com/protonss4fun/khala-plugin
openclaw gateway restart
```

`openclaw plugins list` should show `khala` as a native plugin. The plugin has no npm dependencies.

**2. Sign in.** OpenClaw has no Khala commands, so run the device flow from a terminal, as the user
the Gateway runs as. The key goes to `~/.khala/credentials`: if you already signed in through
Claude Code or another agent, skip this step.

```bash
git clone https://github.com/protonss4fun/khala-plugin.git ~/khala-plugin
node ~/khala-plugin/scripts/device-login.js
```

**3. Add the MCP server.** Khala's MCP server takes OAuth, which OpenClaw supports: add the server
with no key to `~/.openclaw/openclaw.json` and sign in once. OpenClaw registers itself with Khala,
opens the sign-in in your browser and keeps the token, which it renews by itself, so no key is
written to any file. Tried: the sign-in, a tool call and the token's renewal.

```json
{
  "mcp": {
    "servers": {
      "khala": {
        "url": "https://console.khala.p4f.app/api/mcp",
        "transport": "streamable-http",
        "auth": "oauth"
      }
    }
  }
}
```

```bash
openclaw mcp login khala
```

Sign in the same way every time, with the Gateway running or with it stopped: OpenClaw registers
the return address of the one it used first, and Khala refuses the other (it says the agent's return
address is not the one it registered). `openclaw mcp logout khala` clears the registration, and the
next sign-in makes a new one.

If you prefer the key, OpenClaw expands `${VAR}` in an MCP server's headers, so the config holds only
the variable's name. Export the key where you start the Gateway:

```json
{
  "mcp": {
    "servers": {
      "khala": {
        "url": "https://console.khala.p4f.app/api/mcp",
        "transport": "streamable-http",
        "headers": { "Authorization": "Bearer ${KHALA_API_KEY}" }
      }
    }
  }
}
```

```bash
export KHALA_API_KEY="$(sed -n 's/^KHALA_API_KEY=//p' ~/.khala/credentials)"
```

OpenClaw names the tools `khala__search_memory` and `khala__get_context`.

### What works in OpenClaw

| Piece | OpenClaw hook | In OpenClaw |
| --- | --- | --- |
| Memory at session start | `before_prompt_build` (the session's first turn) | Yes, added before the first prompt (`prependContext`). |
| Context for subagents | `subagent_spawned`, then `before_prompt_build` | Yes, by OpenClaw's documentation: a spawned session's first turn gets the context its requester's session got at its start, and no prompt hooks; its hooks run under that session, and its conversation is not captured, as in Claude Code. Not tried with a real subagent yet. |
| Answer from memory, per-prompt snippets | `before_prompt_build` | Yes. |
| Prism | `before_tool_call` (`read`, `exec`) | Yes. The shell and a whole `read` are covered as in Claude Code; the call is blocked with the file's map as the reason, which the model reads. |
| Error recall | `after_tool_call` | Yes, on the next turn: OpenClaw hooks cannot add to a tool's result, so the notice goes with your next prompt. Off by default (`KHALA_ERROR_RECALL=1`). |
| Session alerts | `after_tool_call` | Yes, for a secret in what a tool answers. The notice goes with your next prompt. The rest is looked for on the server, in the conversation the capture sends, and you read it at the next session start. Off by default (your org's setting). |
| Fresh MCP answers | none | No. With the `claude-cli` runtime no hook can change a tool's result. |
| Capture | `agent_end`, `session_end`, `before_compaction` | Yes, on the server. The plugin writes your messages and the model's answers as OpenClaw stores them (`before_message_write`) to a transcript under `~/.khala/tmp`, removed after a week, and the hook sends it to the server's inference in parts of 30,000 characters or after 15 minutes, and what is left when the session ends (`/new`) or is compacted. |
| Session usage | `llm_output` | Yes. Each request's usage, with 1-hour cache writes apart. |
| Prism follow-up, control group, cost by branch | none | No. They read Claude Code's transcript. |
| Session bar, `/khala:*` commands | none | No. They are Claude Code features; sign in with the script above. |

With the `claude-cli` runtime OpenClaw leaves out your Claude Code plugins and hooks in its own
turns, so Khala does not run twice. In OpenClaw the capture always goes through the server: the
conversation leaves the machine (up to 40,000 characters per part), as in the "Session transcript"
row of [What leaves your machine](#what-leaves-your-machine). Without a credential every hook stays
silent, as in Claude Code.

## Use it in Zed

Zed's own agent has no hooks: only MCP and instruction files. Other agents run inside Zed through
the Agent Client Protocol (ACP), and what Khala does there depends on the agent.

| How you use Zed | Memory search (MCP) | Hooks and capture |
|---|---|---|
| Zed's own agent | Works, configured by hand (below) | None: Zed documents no hooks |
| Claude Code through ACP ("Claude Agent") | Its own MCP servers, and Zed's forwarded over ACP | **Untested.** Zed's docs say nothing about hooks or plugins in ACP mode; run it once and check `~/.khala/audit.log` before counting on it |
| Codex through ACP | Its own `~/.codex/config.toml` (see [Use it in Codex](#use-it-in-codex)) | Not documented for ACP; untested |
| `claude` in Zed's terminal | Works | Works: it is plain Claude Code |

**MCP server for Zed's own agent.** Khala's MCP server takes OAuth, and Zed starts the MCP OAuth
sign-in for a remote server that has no `Authorization` header. Add the server with only its URL to
your **user** settings (`zed: open settings file`; `~/.config/zed/settings.json` on macOS and
Linux), or through Settings → AI → MCP Servers → Add Server → Add Remote Server:

```json
{
  "context_servers": {
    "khala": { "url": "https://console.khala.p4f.app/api/mcp" }
  }
}
```

When Zed asks you to authenticate the `khala` server (the **Authenticate** button next to it), approve
in the browser; the server is ready when its dot turns green. No key is written to any file. Not tried with Khala yet.

If you prefer the key, sign in with `node ~/khala-plugin/scripts/device-login.js` and send it in
the header:

```json
{
  "context_servers": {
    "khala": {
      "url": "https://console.khala.p4f.app/api/mcp",
      "headers": { "Authorization": "Bearer <your Khala key>" }
    }
  }
}
```

Zed does not document environment variables in `headers`, so the key is written in that file: keep
it in the user settings, never in a project's `.zed/settings.json`, which goes into commits. The
sign-in above keeps the key out of the file.

**Instructions.** Zed's agent reads only the first instructions file it finds (`.rules`,
`.cursorrules`, ..., `AGENTS.md`, `CLAUDE.md`, ...). A line there asking the model to call
`get_context` before exploring the repository is advice, not a rule: nothing makes the model call it.

## Other MCP clients

These clients connect by the MCP server alone, with no hooks adapter (Devin web too; the Devin CLI has one, in [Use it in Devin](#use-it-in-devin)), and search the memory
(`search_memory`, `get_context`). They do OAuth: add the server with no key and approve the
organization in the browser. The step by step with your environment's URL is in the portal, under
**Connect agent**. Khala only speaks Streamable HTTP: SSE gets a 405, and the middle column has the
field that prevents it.

| Client | Server configuration | Watch out |
|---|---|---|
| Claude.ai, Desktop and Cowork | `claude.ai/customize/connectors` → **Add custom connector**, the URL, OAuth | a URL ending in `/sse` picks SSE |
| Cline | `{ "mcpServers": { "khala": { "type": "streamableHttp", "url": "https://console.khala.p4f.app/api/mcp" } } }` | without `type`, Cline uses SSE. Sign in with `cline mcp` → **Authorize OAuth**; if your version does not, use a personal key in the header |
| Kiro | `{ "mcpServers": { "khala": { "url": "https://console.khala.p4f.app/api/mcp", "oauthScopes": ["mcp", "offline_access"] } } }` in `~/.kiro/settings/mcp.json` | without `oauthScopes`, Kiro asks for `openid email profile` and Khala answers `invalid_scope` |
| opencode | `{ "mcp": { "servers": { "khala": { "type": "remote", "url": "https://console.khala.p4f.app/api/mcp" } } } }`, then `opencode mcp auth khala` | the server name goes under `mcp.servers`, not straight under `mcp` |
| Muse Code | `{ "mcp_servers": { "khala": { "transport": "streamable_http", "url": "https://console.khala.p4f.app/api/mcp", "mode": "optional" } } }`, then `muse mcp login khala` | with the default `mode`, `required`, a Khala failure aborts the run |
| Devin web | Customize → MCPs → **New MCP**, HTTP, the URL, OAuth | pick **Personal** access: with Organization, one authorization serves everyone in the Devin org, with your role in Khala |

The scope the agent asks for is `mcp`. The endpoint refuses every call with an `Origin`, so a client
that runs in the browser (vscode.dev, MCP Inspector in direct mode) does not connect.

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
> `types/`, `scripts/device-login.js`, `scripts/khala-share.js`, `scripts/khala-audit.js`, `scripts/khala-doc.js`) raises the `version` in
> `.claude-plugin/plugin.json`. Without it, `claude plugin update` delivers nothing, and CI fails
> the PR.

Issues and pull requests are welcome at
[protonss4fun/khala-plugin](https://github.com/protonss4fun/khala-plugin). Every change comes with
a test, and CI runs lint, Jest with coverage thresholds, `claude plugin validate --strict` and
`claude plugin test`.

## License

[MIT](LICENSE) © 2026 P4F
