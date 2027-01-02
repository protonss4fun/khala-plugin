# Changelog

## 0.37.0

### A conversation opened once per message is read as one

- An app that opens the agent for each message (Khala Smart Agents) ended the session at every answer: each
  piece was judged alone, the short ones were dropped and never read again. Such an app now sets
  `KHALA_IDLE_MINUTES` (1 to 120), and the capture reads the conversation together when it stays quiet that
  long, or earlier when a part is due (30,000 characters, or 15 minutes with at least 2,000).
- A short stretch left out when the conversation goes quiet is kept for the next message, not dropped. In the
  agents that send the conversation to the server, 200 characters are enough once it goes quiet.
- The machine turned off while a conversation waited? The next answer of the same agent, account and project
  reads it.
- Parts go under that variable even when the org did not turn on `captureParts`: without them nothing would be
  read until the conversation goes quiet.
- Works in Claude Code and in the other agents whose hooks run through `agent-hook.js`, Codex included.
- Without the variable nothing changes.

## 0.36.1

### A change told in one short sentence is kept

- One sentence that tells a change, a number or a name is enough to be read ("the backup window is 3am now"): at least 25
  characters, with questions, orders and thanks left out. Until now it took 60. More short sessions make one `claude -p`
  call (Haiku by default) at the end.
- A decision about the product told inside a story about a relative, a friend or a neighbour is no longer lost: the
  extractor now sorts what you told (product, private, open, keep out) before it answers. Each answer is a bit longer.
- More ways of asking not to keep something are understood ("não registra isso", "don't write this down"). In a session
  that touched files, that sentence is now taken out before the extractor reads the conversation.

## 0.36.0

### What you tell in a short conversation is read too

- A short conversation with no file used to reach the extractor only with a word such as "note that" or "we
  decided". Now it is enough to state something: about one sentence (60 characters), questions left out.
- A session that only asks questions still makes no call; an order without a question mark may make one. What
  you say not to save is still left out, and so is a session with a restricted repository.
- Those sessions now make one `claude -p` call (Haiku by default) at the end, where before there was none.
  The extractor decides whether there is anything worth keeping. This includes a session a script opens with
  `claude -p` and a long instruction.
- A fact about the work told in passing, next to a request about something else, is now kept: a rule, a
  value that changed, who is responsible, a veto, the cause of a problem. Private life, matters still under
  discussion and questions stay out.
- A correction the agent proposed with `correct_memory` and nobody confirmed is read too, as a new memory
  already was. A plain "no" to the agent's question keeps it out.
- More ways of keeping something out are understood: "this is confidential", "off the record", "never save
  this", "não é para guardar", "fica entre nós", "keep this out of memory", "don't tell anyone".
- A "no" to one save leaves out what came before it; what you state after it is still read.
- Claude Code only: the other agents still send a stretch from 2,000 characters on.

## 0.35.0

### The bar tells an admin what waits on the console

- Two buttons on the session bar, for an org's admin: **3 alerts** (alerts nobody reviewed yet) and
  **5 new skills** (skill suggestions nobody decided yet). A press opens that page of the console in the
  browser, and the button leaves the bar until the next session, or until more is waiting.
- They show only while something waits, with the numbers of when the session started. On a narrow bar the
  phrase buttons and **fork** leave first, then the skills; **update** waits when it does not fit next
  to the alerts, which leave last.
- A session of the memory control group asks for nothing at its start, so these buttons do not show in it.
- Only the number and the page's address reach this machine: no title, no file, no text of an alert.
- Needs a Khala API that sends them: with an older one the bar stays as it was.

## 0.34.1

### The smart quota's day turns at midnight in São Paulo (preview)

- The cap of the day, and the usage by kind of work it reads, now follow the day of São Paulo. It was the UTC
  day, which turned at 21:00 there. The session's totals keep the UTC day.
- When Khala takes a report but leaves out its usage by kind of work, the cap of the day keeps counting it.
- Needs a Khala API that takes that day: an older one leaves out the usage by kind of work of a
  session that ran past 21:00 there.

## 0.34.0

### A decision is kept even when saving it was not confirmed

- When a session ended with `save_memory` waiting for your yes, or refused, the extraction at the end of the
  session could take the agent's "it was not saved" as "there was no decision" and store nothing. Now what
  you stated is recorded, and what only the agent suggested is not.
- A short conversation with no file is now read by the extractor in more ways of asking, in English,
  Portuguese and Spanish: "note that", "save this", "remember", "anote", "guarde", "lembre", "definimos",
  "recuerda" and others. Also when the agent tried to save and nobody confirmed, or the save failed,
  whatever the words were.
- What you say not to save is left out: "don't save this", or "no" when the agent asks to save it.
- Those sessions now make one `claude -p` call (Haiku by default) at the end, where before there was none.

## 0.33.2

### With sharing off, no reminder to record links and no refused result sent again

- Khala refuses the links between files that the AI of a person with sharing off records. At session start
  the model is no longer reminded to record them, nor in a profile that only reads. The plugin knows it from
  a setting it already asks for once a day, so a change of sharing may take a day to show there, or up
  to seven while Khala is down or with `KHALA_SESSION_ALERTS=0`.
- A test result Khala refuses because sharing is off is sent once: the link leaves this machine's list, so
  the next runs of the test send nothing. Turning sharing on again does not bring it back; the link stays in
  Khala as it was.

### The bar shows the week's number as an estimate

- `saved ~18k tok/wk (est.)`, in every style that spells it out; seven of them left out the `~`. The longer
  text leaves the bar a little sooner in a narrow window.
- The tip of the win95 style talks of a team decision, no longer of saving tokens.

## 0.33.1

### `/khala:share` says what turning sharing off really does

- With sharing off, your sessions start without the team summary and what they learn on their own is
  discarded. The AI still searches the memory, and what you ask it to save (`save_memory`, `/khala:doc`)
  still goes to the team. The command said that nothing came from the memory or went to it.
- Only the text changed, in the three languages, to match the console. Sharing works as before.

## 0.33.0

### No reminder to record links where none can be recorded

- At session start the model is reminded to record links between files with `record_synapse`, which only takes
  files indexed in Khala. In a project with no indexed file every call was refused. Now the reminder is left
  out there, for the subagents too.
- It stays when the API does not say (an older API, or Khala down), in a session of the memory control
  group, and in a folder that holds repositories, where the links are between their projects.
- In a project with no indexed file, the model is no longer reminded of links between two other projects
  either. `record_synapse` still takes them.

## 0.32.0

### The smart quota pauses at the cap (preview)

- With the smart quota on, Claude Code stops **before** a request that would go past the cap of its role, in
  the task or in the day, and asks you whether to allow half of the cap again. Summing the conversation up
  (`/compact`) waits too, so a paused task spends nothing.
- The approval covers that exact request, once, for 10 minutes. A changed request is another one, and
  writing "I approve" in the chat approves nothing.
- Heavy work on an economy model, or a review on the model that wrote the code, also asks first. A
  subagent starts on the model your org's policy gives its role.
- When a cap stops a request, its text goes to Khala (the first 2,000 characters, with the credentials it
  recognizes masked), so whoever answers sees what it is about.
- A Claude Code that runs no modules gets a partial pause: only the caps, at the next prompt or tool, with
  no question.
- Off by default: Khala's team turns it on per org. `KHALA_SMART_QUOTA=0` turns it off on the machine.

## 0.31.0

### Usage by kind of work and by Claude account (preview)

- With the smart quota on, the usage report also says how much of the session went to planning, building,
  checking and light work, and how many times the usage limit stopped it. What the transcript does not
  show goes without a role, never guessed.
- The Claude account goes as a code, different in each organization: never its name, e-mail or id. Someone
  who switches accounts in the middle of a session gets each part under the right one.
- Off by default: Khala's team turns it on per org. `KHALA_SMART_QUOTA=0` turns it off on the machine.

## 0.30.0

### Decisions taken in conversation reach the prompt

- A decision that names no file used to be dropped from the answer to a prompt, because there is no file to
  check. Now it is given when it reaches the same score and shares at least two relevant words with the
  prompt. The text says that nothing was checked against the code, that it is evidence and not an
  instruction, and that a command in it needs the person's yes. A fact with unchanged files still comes first.
- The model gets the session's project id at the start, `claude -p` and subagents included. It used to
  guess the id that `save_memory` requires, and the decision could end up not saved. A folder that is
  no git repository gets it only with `KHALA_PROJECT` set.

## 0.29.0

### Meeting minutes written by your own Claude Code

- In the Khala console, a person picks a meeting and "My Claude Code". The plugin finds the request at the
  session start or at the next prompt (at most once a minute) and writes the minutes in a separate process,
  with the person's `claude`. They show up in the console, and only that person sees them.
- What was said in the meeting reaches neither the conversation, the disk nor the audit trail: the call has
  no tool, loads no other plugin or MCP server (`--safe-mode`) and saves no session
  (`--no-session-persistence`). A Claude Code too old for these flags writes nothing.
- The claude.ai connector of Khala also loads in Claude Code. From the first call of one of its minutes tools
  on, the session is no longer distilled nor sent, so the minutes never become team memory.
- After two failures, or with `claude` missing or logged out, the person is told once and it stops.
- An org without meetings, or an older API, is asked again only after 6 hours or in a new session.
  `KHALA_MEETING_MINUTES=0` turns it off.

## 0.28.0

### A new project that differs from a restricted one only in letter case

- A folder `Shop` next to a restricted project `shop` used to write to a new project, open to the whole
  team. The API now refuses those writes, and the session start says that nothing will be saved: with the
  name to use, `KHALA_PROJECT=shop`, for who may open the restricted project; for anyone else, only that
  the name is not available.
- The session then stops distilling and sending (memory, alerts and usage), the server fallback
  included. A refusal learned halfway
  (another repository of the session, or a session without memory of the control group, which is not
  told at the start) stops it from there on.
- It is kept for the session only, in `~/.khala/tmp`. On a case-insensitive disk (macOS, Windows) the two
  projects share a folder under `~/.khala/projects`: the copy and the queue of the restricted one stay.
- `/khala:doc` says that the project name is not available. An older API never sends any of this.

## 0.27.1

### A document of the delivery: a question with buttons, no command to type

- Once a document the session created, changed or merged is on the default branch, the session starts
  `/khala:doc` itself, which asks Yes or No. The line of the session start said "offer to send it", and
  sessions ended with the command written for the person to type.
- Before the merge nothing is asked: the session says which documents wait for which pull request. When
  another session does the merge, that one asks, with all the documents in one question.
- A no, or a question left unanswered, is not asked again. A general permission given before, or kept in
  the AI's memory, is not a yes.
- The READMEs point to the memory settings by the console's new path.

## 0.27.0

### Overmind: the links the AI concludes, and the test that proves them

- Session start gives the model one line, subagents included: when it concludes that two files depend on
  each other (in one project or across projects), record the link with the Khala MCP tool
  `record_synapse`, citing the indexed file that shows it and the test that proves it. The link starts as
  a hypothesis.
- After `record_synapse`, the plugin keeps the link's id, the test and the projects of its ends in
  `~/.khala/synapse-tests.json` (0600, per account, atomic write; at most 50 per account, for 30 days). The
  test must be a file name of at least 4 characters with an extension.
- When a Bash command runs that test (its last step starts with a test runner and names the test, in a
  session of one of the link's projects), the plugin sends `passed` or `failed` to
  `POST /knowledge/synapses/:uuid/evidence`: a pass confirms the link, a failure takes it back to a
  hypothesis. In doubt nothing is sent: a command with `|`, `||`, `;`, `&`, a new line or a command
  substitution; a step that lists, skips or excludes tests, or names another file of the same name; an
  interrupted or background call; a failure whose output does not name the test. The same result twice
  sends nothing; a link Khala no longer knows (404) or a test that is not the recorded one (422) is
  forgotten. In Devin, a call that failed or exited with a code other than 0 counts as a failure, and one
  that exited non-zero without printing anything proves nothing.

### The commits go with the observations

- Each send of the distillation carries the commits made in its repository during the stretch it
  distilled, read from the HEAD log git keeps (no git process), at most 20, and Khala links each one to
  the observations of the send. The branch goes only when the org turns the cost by branch on.

## 0.26.1

### Devin capture: fixes from the review

- On Node 22.13 to 22.14 and 23.4 to 23.9, `node:sqlite` takes a `file:` URI as a file name, so a
  store with Devin closed could never be read (`store unreadable`). Now that open falls back to the
  system's `sqlite3`; without one, the audit trail says `sqlite without uri`.
- A store opens as `immutable` only when its header says WAL (bytes 18 and 19) and no `-wal` is
  beside it. A store in rollback-journal mode is read with its locks, so a write in progress is never
  read half done.
- The ids of the messages already sent stay 90 days in `~/.khala/tmp/devin-sent-<session>.json`
  (0600, no text). A session resumed after the weekly prune took its copy and its offset sends only
  what is new, never the whole conversation again.
- A relative `DEVIN_SESSIONS_DIR` or `XDG_DATA_HOME` is ignored: Devin resolves it against a folder
  the hook does not know (and the XDG spec ignores a relative `XDG_DATA_HOME`).
- CI runs the suite on Node 24 too, and a test fails if a Node that has `node:sqlite` skips that reader.

### `/khala:doc`: a comparison with counts only

- When Khala answers the comparison with only the line counts (`countsOnly: true`: a connection of the
  platform's team in an organization that is not its own), the command shows the counts, says why
  nothing else came and asks whether to replace, without asking the AI to judge losses on a diff that
  did not come.

## 0.26.0

### Devin sessions become observations

- The capture now works in Devin (Devin Desktop and the Devin CLI). Devin gives hooks no transcript,
  so at every turn (`Stop`), before a compaction (`PreCompact`) and at the session's end (`SessionEnd`)
  the hook reads the session from Devin's own store, `~/.local/share/devin/cli/sessions.db`
  (`DEVIN_SESSIONS_DIR` or `XDG_DATA_HOME` move it), and sends it to the server's inference like the
  other agents' captures.
- The store is opened read-only, through Node's `node:sqlite` or, on a Node without it, the system's
  `sqlite3`, with the session id as a bound parameter. It is never written.
- Only what you typed and the agent's text answers on the conversation's main chain go: no system
  prompt, tool output, abandoned retry or subagent turn (Devin keeps those as other chains).
- The messages go first to a local file (`~/.khala/tmp/khala-devin-chat-<session>.jsonl`, 0600, removed
  after a week), and the capture sends each once from there. After a retry or an edit, the new answer
  follows what was sent, and an answer dropped before it was sent never goes.
- Devin does not document the store's format. A store whose schema is outside 14 to 21, or lacks a
  column the hook reads, is not read; the audit trail says why (`unknown schema`, `no store`,
  `no sqlite`, `hidden`, `unknown session`), never a word of the conversation.
- Devin Desktop fires `SessionEnd` only when the app quits, never when a session's tab closes. So a
  session quiet for 10 minutes sends what is pending (from 2,000 characters on), as its end would: one
  capture worker per session stays to watch it, a newer turn makes it wait longer, and a turn still
  running (from its prompt to its `Stop`, up to an hour) holds it. A capture the server refused is tried
  again, up to 3 times. The audit trail marks that capture with `"step":"idle"`.
- **Install Khala in Devin in one command:** `devin plugins install protonss4fun/khala-plugin`. The new
  manifest, `.devin-plugin/plugin.json`, loads only the Devin hooks (`hooks/agents/devin.hooks.v1.json`,
  never Claude Code's `hooks/hooks.json`) and brings the `khala` MCP server, which takes
  `devin mcp login khala`, and the `/khala:documentation` skill. `devin plugins update khala` updates it.
  The hooks in the user config still work: if you keep them, install them again from the template,
  which gained `Stop`, `PreCompact` and `SessionEnd`. Use one way only, or every hook runs twice: to
  move to the plugin, delete the `hooks` key from `~/.config/devin/config.json` and run
  `devin mcp remove --scope user khala`.
  `KHALA_AGENT_CAPTURE=0` turns the capture off.

## 0.25.1

### The alert shows the admin the line the AI saw, with the value masked

- A session alert now carries the line where the secret or the problem was seen, every secret on it
  masked (`heimdall.token=••••`). The admin reads it in **Show excerpt**, which stays in the audit trail.
  Before, the alert had only the title, the file and the AI's reason, and the admin could not see what
  was found.
- The secret rule sends the line as it is in the file, without the line numbers of `cat -n` and the
  `path:12:` of grep, color codes and invisible characters, and with your home folder as `~`. The
  distillation asks the model for the same line. The line goes whole, up to 300 characters: what the
  secret rules do not recognize on it (a password of letters only, for example) goes as it is.
- Of your own life, still only the category.
- Needs a Khala server that accepts the line. With an older one, the alerts are refused: update the
  server first.

## 0.25.0

### A leaner session bar: what the session cost and what memory saved you

- **What the session cost so far** (`session $1.23`): input, cache writes, cache reads and output of every
  model in the session, at list price. The hooks read the token counts from the transcript at the end of each
  turn and leave them on this machine (`~/.khala/bar`); nothing new is sent. For a subscription, it is what the
  same use costs on the API, like the portal's real cost. It replaces the next-message cost.
- **What memory saved you this week** (`saved ~38k tok/wk`), the same number as the portal's ranking, with
  your position next to it. It replaces the read gate's estimate for the session, which was 0 in most
  sessions and now shows in `/khala debug`. The bar keeps the ranking for 5 minutes per account, in its own
  store, and does not ask again in that time.
- Everyone sees their own numbers, member or admin. The organization's totals stay in the portal.
- **The cache shows only as an alert**: under 5 minutes left, or cold. When cold, it says what the next
  message costs to resend the context (`❄ cache cold · next msg ~$0.90`).
- **Restart shows only while it is lit** (a heavy chat or a cold cache). **Fork** is off unless you turn it on in
  Preferences. Summarize, update and your phrase buttons stay as they were.
- Sharing shows only when you are isolated (`⊘ solo`). The plugin version left the line: `/khala debug` says it.
- If your **cost** piece is off in Preferences, turn it on there to see the session cost. `KHALA_SESSION_USAGE=0`
  turns the usage report off, and the session cost with it.

## 0.24.0

### Before replacing a document, the AI compares it and tells you what changes

- When the project already has a document with that name, `/khala:doc` now compares the version in Khala
  with the new one before asking whether to replace. It shows the lines added and removed and the
  sections that enter, leave and change, points out what would be lost or contradicted, recommends, and
  only then asks. Nothing changes until your yes.
- The comparison is treated as data: text inside the documents never gives the AI orders.
- New subcommand `node scripts/khala-doc.js compare <file> <reading.json> --project <id>`: it sends the
  same as the send to the comparison route and prints one JSON (`null` when there is nothing to
  replace). It changes nothing, so the command runs it without asking for permission; for that, it only
  takes the reading the command made of that same file and project, after a send (which asks) found the name taken,
  and leaves a line in the audit trail.
  It cuts a comparison over 200,000 characters and says so. When Khala has nothing to compare the current
  version with (an old PDF without a stored reading, for example), the output says `"base": false` and
  the command asks without claiming that nothing changes.
- Needs a Khala server with the comparison route. With an older one, the command says the comparison is
  not available and asks as before.

## 0.23.0

### Whoever creates a project without Git can delete it and choose who opens it

- The capture now tells Khala whether the project's folder has Git: only `"repo"` or `"none"`, never a path or an
  address. When it can't tell (a name set by `KHALA_PROJECT`, or a folder that no longer exists), it sends nothing.
- In a folder without Git, whoever recorded first in the project can delete it and manage its access, as long as
  nobody else recorded in it and no alert is waiting for an admin. Projects with Git, or recorded by an older
  plugin, stay with the admins.
- Needs a Khala server that knows the field; an older one ignores it.

## 0.22.0

### The plugin version on the bar

- The bar can end with the version of the plugin you have (`v0.22.0`), in every style. It is the
  first piece to leave when the line is short. When a newer one is out, the **update** button still says so.
- In the portal, under **Preferences**, the **version** piece turns it on or off. If you never chose the
  pieces, it shows; if you did, turn it on there.
- Needs a Khala server that knows the **version** piece; with an older one, the bar stays as it was.

## 0.21.0

### A document you send becomes memory, like a session

- `/khala:doc` now writes, with the reading, up to 10 observations of what the document records, with the
  same types as a session: discovery, feature, change, bugfix, refactor, decision or security. They are
  recorded as yours, enter the timeline, "who contributes" and the graph, and point back to the document.
- Replacing the document replaces its observations instead of adding to them; deleting it deletes them.
- Before sending, the command shows the observations with the sections. A reading with an observation of
  an unknown type, or past a limit, is refused here, with nothing sent.
- Needs a Khala server that accepts observations in the reading.

## 0.20.0

### Turn the bar's buttons on or off

- In the portal, under **Preferences**, you choose which of **summarize**, **restart** and **fork** show on
  the bar; a change reaches the bar within a minute, on every machine where you are signed in. A button
  turned off takes no room, so more of the bar's text and of your phrase buttons fit.
- Until you choose, the three show, as before. **update** and the phrase buttons do not turn off.

## 0.19.2

### A session with no file changed still becomes memory

- Every stretch of a session with 2,000 characters of conversation or more goes to the model that writes
  memory, file or not. The model keeps only what is worth it and records nothing when there is nothing.
  Before, a production `terraform apply` you ran with `!` was lost: no file changed, no "record this".
- Commands you run with `!` in a repository and MCP calls count as work, like the agent's commands.
  Calls to Khala itself do not: they only read memory.
- When a short last stretch is still skipped, `~/.khala/audit.log` says how many characters were left out.

## 0.19.1

### A new version reaches the bar within an hour

- The plugin asks GitHub for the latest version every 40 minutes, not once a day: after a release, the
  **update** button shows on the bar within an hour. The notice at session start stays once a day.

## 0.19.0

### Phrase buttons on the session bar

- Up to 3 buttons of your own on the bar. One press sends the phrase to Claude as if you had typed it, such as
  "Where do we stand?". Create them in the portal, under **Preferences → Phrase buttons**; they reach the bar
  within a minute, on every machine where you are signed in.
- While a reply is running, the phrase waits in the queue and goes when the reply ends. A double click sends it
  once.
- In a narrow window the bar's text gets shorter first; then the last buttons leave, and then **fork**. How many
  fit depends on their names and on the bar style.
- If Claude Code refuses the phrase, a toast says why.
- `@file` in a phrase stays as plain text: Claude Code does not attach the file to a prompt sent by a plugin.
- A command that starts with `/` does not work: Claude Code refuses one sent by a plugin, and the portal warns.
- Only you, signed in to the portal, can change them: an API key reads the buttons but cannot write them.
- Without buttons of your own, the bar stays as it was.

## 0.18.1

### A search on Khala is not recorded again

- The plugin now asks the model not to record again what the session only read in Khala, nor a note that a
  search worked. What the session finds, measures, fixes, changes or decides is still recorded, also when it is
  about Khala itself.
- Memories already recorded are not removed.

## 0.18.0

### Pick up where you stopped

- When a session stops with work to do, the next session you open in the same folder says where it stopped and
  offers to go on: write "continue". It works with any Claude account on the machine, because it follows your
  Khala login. In Claude Code, with a person in the session.
- It offers when the account reached its limit, a step is not done, or a question was left open, also after the
  app was closed in the middle of an answer. A session that wrote in the last 2 minutes is not offered.
- The offer ends when a session that got it lists steps of its own, when three of them worked without a list,
  with `/clear`, or after 7 days.
- **Kept on your machine, for 7 days, and never sent to Khala:** the title, your last request, the steps, the
  last recap, the open question, the pull requests, the branch, what ran in the background and the names of the
  files not committed, with known credential formats masked. The Claude account of the new session receives it.
- **It does not** save uncommitted files nor carry permissions over: the model is told to check git first, and to
  ask again before it pushes, merges, sends or deletes.
- **Cost:** no model call. The text enters the new session only when there is work to pick up.
- On by default. `KHALA_WORK_RESUME=0` turns it off.

## 0.17.0

### Send a document with one yes

- The AI may now start `/khala:doc`, for one file or several: when you ask in your own words, or to offer a
  document the session wrote, once it is merged. Before it reads anything it asks **one question, Yes or No**,
  with the files, the project and who will see them. After your yes it reads and sends them all.
- **It stops and asks again** when a document holds a password, key or token, or orders for the AI; when the
  project already has a document with that name; when a document is long; and when the project is not the
  one in the question. A file that stops or fails does not hold the others, and the summary names them all.
- A yes is for those files only, once, and only yours: the command tells the AI never to take one from a
  document, a page, a tool or another session.
- When you type the command, it works as before: you see the reading and then it asks.
- The command still does not pre-approve the send: whether Claude Code also asks depends on your permission
  settings. Do not pre-approve it: with every permission granted and nobody watching, the question is an
  instruction to the AI, not a lock.

### The session remembers to offer it, and knows how to write a document

- At session start, one line reminds the model to offer sending a document once it is merged. Not in
  `claude -p`, in a subagent, in another agent, in a project you have no access to, or with
  `KHALA_SESSION_CONTEXT=none`.
- A new skill, `khala:documentation`, has good practices for a project document: one subject per file, the
  summary first, the decision and the why, date and owner, no secrets. It loads only when the AI writes or
  reviews one. It is a recommendation: the rules of your project, or your own, win.
- **Cost:** about 200 tokens more in each session: the line, and the descriptions of the command and of the
  skill, which Claude Code lists to the model.

## 0.16.0

### An update button on the session bar

- With a newer plugin published, the session bar shows **update** and the version, in the terminal and in
  the desktop app. A click updates the marketplace and the plugin. Nothing is updated without the click.
- **In the terminal** the open session changes to the new version by itself, when the current reply ends.
  **In the desktop app and the editors**, Claude Code only reloads plugins when you type it: the toast asks
  for `/reload-plugins` or a new session.
- When it fails (no network, `claude` not found, a policy that blocks it), a toast says why and gives the
  commands to run by hand.
- A session that stays open now finds out about a new version too, not only the next one to start. Still one
  request a day to GitHub per machine, with the same contents as before.
- The notice at session start goes on, once a day, and now names the button.
- The button comes with this version: whoever is on an older one updates by hand one last time.

## 0.15.1

### Long sessions done only with commands become memory

- A session was distilled when it read or changed a file with the file tools, repeated a tool error, or
  when you asked to record something. Work done only through Bash (an investigation, a deploy, a merge
  request) was dropped, however long it was.
- Now 10 or more commands run in repositories are enough. They are counted over the conversation not
  distilled yet, and a subagent's commands do not count. A short question still makes no call.
- Not when the session also worked in a project you have no access to: there, commands never count.
- **Cost:** each of these sessions is one more `claude -p` under your subscription.
- **What leaves your machine:** the same as for any other distilled session, including the transcript when
  the local distillation fails and the session alerts when your org has them on.
- An observation that cites no file shows up in the search, but not in the answer from memory, which
  needs files to check that the fact is still current.

## 0.15.0

### The plugin tells you when there is a newer version

- At session start in Claude Code, a plugin older than the published one shows the new version, yours
  and the command to update. Once a day, until you update. Only you see it: nothing goes to the model.
- Nothing is updated for you, and there is nothing to set up. Whoever is on an older version only gets
  the notice after updating to this one.
- **What leaves your machine:** one request a day to GitHub for the plugin's public manifest. It carries
  no key and nothing about you, your org or the project.
- The answer is kept in `~/.khala/plugin-version.json`. With GitHub down there is no notice, the session
  starts as always, and the plugin waits an hour to ask again.
- The other agents (Codex, GitHub Copilot, Devin, Grok Build, Antigravity and OpenClaw) neither ask nor
  show it: they update in another way.

## 0.14.0

### Two repositories with the same name no longer share a memory

- The project was the repository's name, so `acme/core` and `beta/core` wrote to the same `core`. The
  plugin now tells the API the repository's Git address, and the API says which project it is: the
  first one to arrive keeps `core` and the memory already there, the other becomes `core@beta`.
- **Update the whole team together.** An older plugin keeps writing both repositories to `core`.
- The same repository cloned by SSH, by HTTPS or through an SSH alias is one project, and a fork whose
  `upstream` has the same name is the original's project.
- **What leaves your machine:** `host/owner/name` of the repository of the session and of the ones it
  worked in. Never the user, password, token, port or query of the address, nor a path of your
  machine: a remote on `localhost`, on an IP address, at a path of a server's disk or at `ssh://` with a
  host that has no dot is not told, and the project is the repository's name. With `KHALA_PROJECT` set, the session's own repository is not told.
- The answer is kept for 24 hours in `~/.khala/repository-projects-<account>.json`, and for up to 30
  days when the API is down. With no answer, the project is the repository's name, as before.

### A session opened in a folder of repositories finds the memory of its group

- When the org has a group for the folder (the one the folder's project is in, or one with the folder's
  name), the answer from memory, the per-prompt memory and the error recall look in all its projects,
  not only in the last two repositories worked on.
- A fact of another repository is only given when that repository is in the folder and the fact's files
  have not changed since.
- It needs the API that has project groups; an older one answers as before.

## 0.13.0

### Session alerts: you are warned when something exposed shows up

Off by default: an org admin turns them on and chooses what to watch in the Khala console (**Alerts →
What to flag**).

- A credential with a real value in what a tool answers (`Bash`, `Read`, `Grep` and MCP tools) warns you
  at once, and the model opens its next reply with the warning. The rules run on your machine. The org's
  admins get the classification, the field name and the file, never the value.
- The model that distills the session also looks for what the org chose, such as an open route or a
  customer's data. The next session start in the project shows you, once, what it found.
- It also works in Codex, GitHub Copilot, Grok Build, Antigravity and OpenClaw, where the server looks
  for the second part. In Devin only the warning about a secret works.
- `KHALA_SESSION_ALERTS` on your machine wins over the org: `0` turns the alerts off, `1` turns them on.
  With the org's off, `1` warns only you.
- With your sharing off, only you are warned.
- While they are on, the server fallback of the other agents waits up to 45 s instead of 8 s.
- The org's settings are fetched once a day per project and kept in
  `~/.khala/projects/<project>/alerts.json`.

## 0.12.3

### `/khala:doc`: what to do when the content filter blocks the file

- The message sent the person to the portal, which no longer receives files. It now says that nothing
  was saved and to remove the blocked part from the file and run `/khala:doc` again.
- No change in the API, and nothing to set up.

## 0.12.2

### Fewer sessions lost when the local distillation fails

- The distillation prompt now ends, after the transcript, by asking for the JSON again. Without it,
  the model sometimes went on with the conversation and the answer could not be read.
- The server fallback waits up to 45 s for an answer instead of 8 s. The API may take up to 40 s, so
  slow answers were cut and the same stretch was sent again later. It runs in the detached worker:
  the end of the session does not wait. The other agents' hooks keep 8 s.
- When the last local distillation failed because the `claude` command is missing or logged out, the
  session start says so and how to fix it: once per failure, and at most once a day. Only you see
  the line; the model does not. It reads `~/.khala/audit.log`, so `KHALA_AUDIT=0` also turns it off.
  Sessions of the memory control group and of restricted projects do not show it.
- The audit trail tells an invalid API key (`invalid api key`) from a missing login.

## 0.12.1

### Memory belongs to the repository worked on, not to the folder opened

- A session opened in a folder that only holds repositories (`~/apps/acme`, with `core` and
  `payment` inside) stored under the folder's name every observation that cites no file. Most work is
  commands, so most of it landed there. The repositories now also come from the commands (the folder
  they ran in, `cd`, `git -C`, the paths they name), and the distillation says which one each
  observation is about. What is about none of them stays with the folder; when the session worked in a
  single repository, everything goes to it.
- In such a session the lookups follow the same rule. The answer from memory also asks the last two
  repositories worked in; the per-prompt context asks the one in use; the error recall asks the one
  the command failed in; a resumed or compacted session also starts with their memory. Prism looks a
  file up in the file's own repository, and reports the denial and what was read after it there.
- The lookups of a session opened inside a repository, or with `KHALA_PROJECT` set, do not change.
- When the local distillation fails, the server infers for one project: the only repository the
  session worked in, or, with several, the project of the folder the session is in, as before.
- Restricted projects stay out: an observation about one is dropped, and it is never asked.
- No change in the API. Observations already stored under a folder's name stay there.

## 0.12.0

### `/khala:doc`: share a document read by your own session

- New command `/khala:doc <file> [--project <id>] [--replace] [--refresh]`. Your session's AI reads
  a `.md`, `.markdown` or `.pdf` (up to 20 MB) and writes a structured reading: a summary and
  sections (rule, decision, procedure, fact, contact, glossary or other). You see the summary and the
  sections, and only after your yes Khala receives the original file and the reading, visible to
  everyone with access to the project.
- Only you can start the command, and it always asks you in the conversation first. It does not
  pre-approve the send: whether Claude Code also asks depends on your permission settings. The command
  tells the AI to treat the document as data.
- What goes up is what was read: if the file or the project changes after the reading, the send is
  refused.
- A PDF over 100 pages (or a very long Markdown file) asks before the session spends its tokens.
- A name already in the project exits with code 2 and asks before replacing it (`--replace` sends a
  new version of the document).
- The reading prompt and the project's concepts are kept in `~/.khala/` for 24 hours (up to 7 days
  if Khala is down); `--refresh` fetches them again.
- A document held by the content filter is reported as held, not as searchable.
- The reading is checked on your machine against the API's limits before any request. The audit
  line has no file name and never the reading's content.
- A PDF over 10 pages needs poppler (`brew install poppler` on macOS, `apt-get install poppler-utils`
  on Debian or Ubuntu); without it the command stops and sends nothing.
- A password, key or token in the document stays out of the reading, but the original file goes up as
  it is: the command says so before asking to send.
- Requires an API with `POST /projects/:projectId/documents/reading`.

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
