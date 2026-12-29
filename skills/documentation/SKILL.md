---
name: documentation
description: Good practices for a project document (guide, decision, report, runbook). Use when writing or reviewing one. The project's or the person's own documentation rules win.
---

# Writing a document the team can use

These are recommendations. **The documentation rules of the project or of the person win** (a style
guide, a template, `CLAUDE.md`, `CONTRIBUTING.md`, what they asked for): look for them first, and use
this list only for what they do not say. Nothing here asks you to create a file nobody asked for, to
block a delivery or to change anyone's `CLAUDE.md`. Write in the language of the project's documents.

| Practice | How |
| --- | --- |
| One subject per file | Two subjects that change at different times are two files, with a link between them. |
| The summary first | The first sentence gives the answer: what it is, what was decided or what to do. |
| Clear headings | A heading says what the section answers: "Roll back a deploy", not "Notes". |
| Tables for repeated items | Several items of the same shape (options, limits, errors) go in a table, not in long text. |
| The decision and the why | What was chosen, what was left out, and the reason. The code already shows the how. |
| Date and owner | When it was written or last checked, and who answers for it: a role or a team. |
| No secrets, no personal data | No password, key or token, and no data of a person. Say where the secret is kept, never its value. Use made-up values in examples. |

## Where it lives

The document lives in the project's repository, and that file is the source. Khala keeps a copy, so the
team finds it by asking. When the file changes, send it again: the copy does not follow it.

Once the document is merged, start the `khala:doc` skill yourself, when it is available. It asks the
person Yes or No, and nothing goes up without their yes. Never write the command for them to type.

## Before you finish

- Does someone who was not here understand it from the first sentence?
- Is every claim checked in the code, the data or the source it cites?
- Can a sentence be cut without losing information? Cut it.
- Do the links and the commands work?
