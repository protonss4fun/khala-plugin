---
title: Proof of the smart quota's pause
date: 2026-12-31
status: done
tags: [smart-quota, hooks, proof]
---

# Proof of the smart quota's pause

> [!NOTE]
> **TL;DR** — for whoever changes `hooks/quota-*`: this runs the real Claude Code with this plugin, against a
> model and a Khala that answer from your machine, and checks what the quota holds back. No account, no cost.

```bash
node docs/quota-guard-proof/prove.mjs
```

Pass the path of another Claude Code to check that version, and part of a case's name to run only it:

```bash
node docs/quota-guard-proof/prove.mjs /path/to/claude "the cap"
```

## What it checks

| Case | What has to happen |
| --- | --- |
| quota off | both requests go to the model, and nothing goes to Khala's queue |
| cap of the task | the second request is not sent, and the approval asked for carries the exact request |
| a message, `/compact` | "I approve" in the chat sends nothing, and a paused summary spends nothing |
| approved | a changed request is refused; the same one goes, once; the next one pauses again |
| heavy work on an economy model | it pauses after the first file is written |
| the model refuses the request | its error reaches the person as it came |
| model of the role | the subagent runs on it, and the main conversation stays on its own |
| subagent at its cap | it stops, and the main conversation goes on |

All 8 passed on 31 December 2026 with Claude Code 2.1.327 (the version in CI) and 2.1.352.

## What it does not check

- The question on the screen: `claude -p` has no one to ask, so the cases approve in the fake Khala.
  `hooks/quota-mod.test.ts` covers the answers to the question.
- The pause where modules do not run: `tests/quota-start.test.js` covers it.

The fake model is the one of [the proof of the mods](../quota-mods-proof/README.md), which shows why both
`turn.step` and `session.compact` have to be held.
