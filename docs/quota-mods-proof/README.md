---
title: Smart quota, slice 0 — what a mod can hold back
date: 2026-12-30
status: proven with a fake model, on Claude Code 2.1.352
tags: [khala-plugin, mods, quota]
---

# Smart quota, slice 0: what a mod can hold back

> [!abstract] TL;DR
> A mod can stop Claude Code before a request reaches the model, keep the session whole so it can go on later, and choose the model of
> a subagent. The pause must hook two events, `turn.step` and `session.compact`: with the first alone, summing up the conversation still
> spends. This is a proof only: the installed plugin does not change.

**Who it is for:** whoever builds the cap and the model by role. After reading it you know which hooks to use and what is still unproven.

## Run it

```bash
node docs/quota-mods-proof/prove.mjs
```

It runs the real `claude` in temporary folders against a fake model on this machine. There is no account and no cost: the key is fake, and
proxy settings send any other address to a closed port. To run one case, add the path of `claude` and part of the case's name:

```bash
node docs/quota-mods-proof/prove.mjs claude "going on"
```

## What was proven

| Question | Answer |
|---|---|
| Does a pause before the first request stop it? | Yes: zero requests, cost 0, and the person sees the notice |
| And in the middle of a turn? | Yes: the tool that was running ends, and the next request is not sent |
| Can the session go on afterwards? | Yes, with `--resume`: same conversation, tool result included |
| Can only a subagent be paused? | Yes, by `agentId`; the main conversation goes on |
| Can the subagent's model be chosen? | Yes, in `agent.spawn`; the main model stays |
| Can the main model change for one request? | Yes, and the next request is back to the session's model |
| Is `turn.step` enough? | **No.** `/compact` asks the model outside it. Hook `session.compact` too and return `skip` |
| What if the check itself fails? | With no working `.catch`, the request goes through. With one, the session pauses, in both hooks |

## What this means for the cap

- Hook `turn.step` **and** `session.compact`, both with a `.catch` that pauses.
- The summary spends too, so it has to enter the session's total. In the proof one `/compact` made two requests.

## Not proven here

- A session with a screen: every case runs with `claude -p`.
- How many tokens the summary spends, as `usage` in the result of `session.compact`: the proof counts requests, not tokens.
- What changing the main model costs in cache: the fake model reports no cache.
- Reading the quota of a subscription, and going on in another account: both need real logins.
- Other requests outside a turn, such as titles and suggestions: nonessential traffic is off in the proof.
- A summary Claude Code starts by itself: only `/compact` was tried.
- Claude Code 2.1.327, the version this repository's CI uses.
