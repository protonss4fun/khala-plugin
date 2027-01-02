#!/usr/bin/env node
"use strict";

// Memory CAPTURE hook by LOCAL DISTILLATION (SessionEnd / PreCompact).
//
// The difference from `session-capture.js` is WHERE the LLM runs, and who pays for it:
//
//   session-capture.js  → sends the RAW TRANSCRIPT to the backend, which calls the Anthropic API
//                         with an API KEY (billed per token, a cost of the SaaS).
//   session-distill.js  → distills HERE, running the developer's `claude` under their
//                         SUBSCRIPTION (flat cost) and sends only the FINISHED OBSERVATION. The
//                         SaaS cost is ~0, and less data leaves the machine (no raw transcript).
//
// Order of preference: distill locally; when that is not possible (no CLI, no subscription,
// timeout, unreadable output), fall back to the old path, `POST /observations/infer`. Memory is
// best-effort: nothing here may break the end of the session or the compaction.
//
// Split into modules: `distill-local.js` (the `claude -p` call and its prompt),
// `distill-transcript.js` (reading transcripts and the distilled offset) and `distill-errors.js`
// (the session's tool errors). This file re-exports what they export for the tests.
//
// Native modules only (hooks/ has no node_modules).

const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const capture = require("./session-capture");
const { learnProjects } = require("./project-id");
const { OUTCOME, outcomeOfStatus } = require("./api-outcome");
const files = require("./session-files");
const sessionRepos = require("./session-repos");
const localStore = require("./local-store");
const { sendAlerts } = require("./session-alerts");
const { watchSession } = require("./distill-alerts");
const { privateTmpDir, ensurePrivateTmpDir } = require("./private-tmp");
const distillLocal = require("./distill-local");
const distillTranscript = require("./distill-transcript");
const { closeSession, withoutMinutes } = require("./private-minutes");
const distillErrors = require("./distill-errors");
const audit = require("./audit-log");
const sessionSeen = require("./session-seen");
const { tryLock, unlock, touch } = require("./file-lock");
const captureParts = require("./capture-parts");
const agentIdle = require("./agent-idle");
const sessionCommits = require("./session-commits");
const memorySettings = require("./memory-settings");
const { isProjectBlocked, isRestrictedResponse, markRestricted } = require("./project-access");
const { isNameConflictResponse, sessionConflicts } = require("./project-name-conflict");

const { distillLocally, distillTimeoutMs } = distillLocal;
const { readTail, readTranscriptFrom, distilledOffset, recordDistilled, subagentTranscripts } = distillTranscript;
const { sessionErrors, errorAloneWorthDistilling, errorsPromptBlock, keepKnownConcepts } = distillErrors;

// Name prefix of the event file the hook hands to the detached worker.
const DISTILL_EVENT_PREFIX = "khala-distill-";

// ONE worker per session at a time. Capture in parts (`capture-parts.js`) dispatches a worker at
// the end of a turn, and PreCompact or SessionEnd can start another while it still runs: both
// would read from the same offset and ingest the same stretch twice. The lock is a directory per
// session; a holder that died leaves it stale after the distillation timeout plus this margin
// (the ingest sends and the server fallback, up to 45 s, run after the distillation). The holder touches the
// lock between its steps, so a slow one that is alive keeps it.
const LOCK_MARGIN_MS = 120 * 1000;
const LOCK_POLL_MS = 500;
// A waiter (PreCompact, SessionEnd) may find a part and then another waiter ahead of it.
const LOCK_WAIT_HOLDERS = 3;

// Time the server fallback gets to answer. The API allows 40 s for an inference (20 s per attempt)
// and this worker is detached, so nobody waits for it. With the 8 s of a hook, 133 of 217 calls
// were cut on one machine (15/12/2026).
const SERVER_INFERENCE_TIMEOUT_MS = 45 * 1000;

// Outcome of a send to `/observations/ingest`: RETRY is queued, RESTRICTED deletes what the machine
// kept of the project (api-outcome.js).
const INGEST = OUTCOME;

/**
 * The audit trail of one run (see `audit-log.js`): each call writes one line with the hook, the
 * session and the step. Tests inject `deps.audit` to see the lines without touching a file.
 * @returns {(step: string, fields?: object) => void}
 */
function trailOf(env, deps, sessionId) {
    const record = deps.audit || ((entry) => audit.record(entry, env));
    return (step, fields = {}) => record({ hook: "distill", step, session: sessionId, ...fields });
}

/**
 * Normalizes what a send returned. The `postIngest` injected by older tests returns a boolean:
 * `true` is accepted and `false` is a definitive refusal, the behaviour from before the queue.
 */
function outcomeOf(result) {
    if (result === true) return INGEST.ACCEPTED;
    if (Object.values(INGEST).includes(result)) return result;
    return INGEST.REJECTED;
}

/**
 * Sends the finished observations to `POST /observations/ingest`. Never throws.
 * @returns {Promise<string>} one of the INGEST values
 */
async function postIngest({ url, apiKey, projectId, observations, sessionId, git, commits, onResult = () => undefined }) {
    try {
        const response = await fetch(`${url.replace(/\/+$/, "")}/observations/ingest`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                ...capture.buildAuthHeaders({ apiKey }),
            },
            body: JSON.stringify({ projectId, observations, sessionId, git, ...(Array.isArray(commits) && commits.length ? { commits } : {}) }),
            signal: AbortSignal.timeout(15000),
        });
        onResult({ status: response.status });
        if (await isRestrictedResponse(response)) return INGEST.RESTRICTED;
        if (await isNameConflictResponse(response)) return INGEST.NAME_TAKEN;
        return outcomeOfStatus(response.status);
    } catch (error) {
        // Network down, DNS, timeout: the API (or the OpenSearch behind it) comes back, so keep it for later.
        onResult({ reason: audit.errorLabel(error) });
        return INGEST.RETRY;
    }
}

/**
 * Before distilling, resends what was left in the queue of the session's projects, in order,
 * stopping at the first one that still does not go in. A REJECTED item (payload 4xx) leaves the
 * queue: resending it will never work, and keeping it would block everything behind it forever.
 */
async function drainPending({ store, projectIds: ids, auth, send, sendFindings = sendAlerts, conflicts = { add: () => undefined }, trail = () => undefined }) {
    // Only resends what THIS account queued (fingerprint of url + key, never the key).
    const owner = localStore.ownerOf(auth);
    const resend = async (payload) => {
        // Turned restricted during this drain (an earlier item got the 404): the rest is not resent.
        if (isProjectBlocked(payload.projectId, { store, owner })) return true;
        let result = {};
        const onResult = (seen) => (result = seen);
        // The queue holds two kinds: the observations of a session, and its alerts (session-alerts.js).
        const isAlerts = payload.type === "alerts";
        const outcome = isAlerts ? await sendFindings({ ...auth, ...payload, onResult }) : outcomeOf(await send({ ...auth, ...payload, onResult }));
        if (outcome === INGEST.RESTRICTED) markRestricted(payload.projectId, { store, owner });
        if (outcome === INGEST.NAME_TAKEN) conflicts.add(payload.projectId);
        // A REJECTED item leaves the queue for good: this line is the only trace of it.
        // Tagged with the session that QUEUED it: that is the session someone investigates.
        const how = { outcome: outcome === INGEST.RETRY ? "still queued" : outcome, project: payload.projectId, count: ((isAlerts ? payload.findings : payload.observations) || []).length };
        trail("drain", { ...how, ...result, session: payload.sessionId });
        return outcome !== INGEST.RETRY;
    };
    for (const projectId of [...new Set(ids)]) {
        try {
            await store.drainQueue(projectId, resend, { owner });
        } catch {
            // unreadable queue: carry on, this session's distillation matters more
        }
    }
}

// ── Distill ONCE, ingest PER REPOSITORY ────────────────────────────────────────────────
//
// A session opened in `my-app` that edits `~/work/khala/...` used to store the observation in
// the `my-app` project WITHOUT any file: `touchedFiles` drops everything outside the cwd. Now
// every touched repository becomes a GROUP, and observations go to the project of the repository
// of the files they cite.
//
// Rules (the first line is the usual case, and it does not change):
//   · the cwd's repo is the "home" group: projectId and paths are THE SAME as before
//     (`resolveProjectId` + `touchedFiles` relative to the cwd);
//   · another repo becomes a group with `projectIdForPath(root)` and paths relative to its root.
//     `KHALA_PROJECT` does NOT apply to it: the override names the session's project, and
//     applying it to the other repo would send it back to the wrong project;
//   · in the prompt, the other repo's files show up ABSOLUTE: that is how the model says which
//     repo each observation belongs to, without a second distillation;
//   · a repo the session only ran commands in (no touched file) is a group too, with no files;
//   · an observation with files from N repos goes to all N. With no file at all, it goes to the
//     repos the model names in `repos`, taken from the list in the prompt; with none named, home;
//   · home may be a plain FOLDER that holds the repos (no git, no `KHALA_PROJECT`). If the session
//     worked in a single repo there, what has no file and no name goes to that repo, not the folder;
//   · the `NO_REPO` group (a file outside any repo and outside the cwd) does not become a
//     project: there is no root to take a name from, and inventing one would scatter ghost
//     projects. It stays out of the prompt too: an observation about it has no file and falls
//     to the home project, as before.

/** The repositories, besides home, whose files the session touched or where its commands ran. */
function foreignRoots({ jsonl, cwd, env, deps }) {
    const rootOf = deps.rootOf || files.findRepoRoot;
    // `findRepoRoot` starts from the directory of the path it gets, hence the made-up child.
    const homeRoot = (cwd && rootOf(path.join(cwd, "_"))) || cwd;
    const folder = sessionRepos.isFolderSession(cwd, env, rootOf) ? { folder: cwd } : {};
    const worked = sessionRepos.workedRepos(jsonl, cwd, { rootOf, ...folder });
    return [...new Set([...Object.keys(files.touchedFilesByRepo(jsonl, cwd, { rootOf })), ...worked])]
        // The home root stays out: what lies in it but outside the cwd is still dropped, as before.
        .filter((root) => root !== files.NO_REPO && root !== homeRoot && root !== cwd);
}

/**
 * Asks the API which project each repository of the session is, before any of them is named: two
 * repositories of the same name are two projects.
 * @returns {Promise<string>} the session's own project
 */
async function learnSessionProjects({ jsonl, cwd, env, deps }) {
    await learnProjects({ home: cwd, others: foreignRoots({ jsonl, cwd, env, deps }) }, env, { patient: true, ...(deps.gitExec ? { exec: deps.gitExec } : {}) });
    return capture.resolveProjectId(cwd, env);
}

/** The session's groups: home first, then one per foreign repository. */
function repoGroups({ jsonl, cwd, projectId, env, deps }) {
    const rootOf = deps.rootOf || files.findRepoRoot;
    const isFolder = sessionRepos.isFolderSession(cwd, env, rootOf);
    const byRepo = files.touchedFilesByRepo(jsonl, cwd, { rootOf });
    // A folder keeps only the files of no repository: one of a repository under it is that repository's alone.
    const touched = isFolder ? byRepo[cwd] || { read: [], modified: [] } : files.touchedFiles(jsonl, cwd);
    const home = { projectId, prefix: "", touched, git: files.gitSignal(cwd, env, rootOf), ...(isFolder ? { isFolder } : {}) };
    const foreign = foreignRoots({ jsonl, cwd, env, deps })
        .map((root) => ({ projectId: sessionRepos.foreignProjectId(root, env, deps), prefix: root, git: "repo", ...(isFolder ? { folder: cwd } : {}), touched: byRepo[root] || { read: [], modified: [] } }))
        .filter((group) => group.projectId);
    return [home, ...foreign];
}

/** The repositories the model may name, without repeats. A folder is no repository: it is what is left when none applies. */
function repoNames(groups) {
    return [...new Set(groups.filter((group) => !group.isFolder).map((group) => group.projectId))];
}

/**
 * The part of the distillation prompt that lists the session's repositories ("" when it worked only
 * at home). It goes AFTER the transcript: before it, the model often went on with the conversation
 * (a tool call) instead of giving the JSON.
 */
function reposPromptBlock(groups) {
    if (groups.length < 2) return "";
    return [
        "",
        "",
        'Repositories worked on in this session. Add to each observation "repos": string[], the ones it is about, using ONLY',
        'names from this list, even when "files" is empty (the commands and the conversation show which one).',
        'Leave "repos" empty when it is not about any of them in particular:',
        ...repoNames(groups).map((name) => `- ${name}`),
    ].join("\n");
}

/** The group's files as the model sees them: relative at home, absolute elsewhere. */
function displayTouched(group) {
    if (!group.prefix) return group.touched;
    const show = (rel) => `${group.prefix}/${rel}`;
    return { read: group.touched.read.map(show), modified: group.touched.modified.map(show) };
}

/** The single file list of the prompt, joining every group. */
function promptTouched(groups) {
    const shown = groups.map(displayTouched);
    return { read: shown.flatMap((t) => t.read), modified: shown.flatMap((t) => t.modified) };
}

/** Turns the displayed (absolute) paths back into paths relative to the group's root. Does not mutate. */
function stripPrefix(observations, prefix) {
    if (!prefix) return observations;
    const cut = (list) => list && list.map((f) => f.slice(prefix.length + 1));
    return observations.map((obs) => ({
        ...obs,
        ...(obs.filesRead ? { filesRead: cut(obs.filesRead) } : {}),
        ...(obs.filesModified ? { filesModified: cut(obs.filesModified) } : {}),
    }));
}

function hasFiles(obs) {
    return Boolean((obs.filesRead && obs.filesRead.length) || (obs.filesModified && obs.filesModified.length));
}

/** Joins the files of two copies of the same observation (two groups, same project). */
function mergeFiles(a, b) {
    const union = (x = [], y = []) => [...new Set([...x, ...y])];
    const filesRead = union(a.filesRead, b.filesRead);
    const filesModified = union(a.filesModified, b.filesModified);
    return { ...a, ...(filesRead.length ? { filesRead } : {}), ...(filesModified.length ? { filesModified } : {}) };
}

/** In a folder session the model may cite a file from the folder (`core/A.java`): the same file as the absolute path listed. */
function withAbsoluteFiles(observations, folder) {
    if (!folder) return observations;
    return observations.map((obs) => (Array.isArray(obs.files) ? { ...obs, files: obs.files.map((file) => path.resolve(folder, String(file).trim())) } : obs));
}

/** The groups of the repositories an observation names (`repos`), in any letter case. */
function namedGroups(obs, groups) {
    const named = new Set((Array.isArray(obs && obs.repos) ? obs.repos : []).map((name) => String(name).trim().toLowerCase()));
    return groups.map((_group, k) => k).filter((k) => !groups[k].isFolder && named.has(groups[k].projectId.toLowerCase()));
}

/** Where an observation with no file and no named repository goes: home, or the only repository of a folder session. */
function defaultGroup(groups) {
    const others = new Set(groups.slice(1).map((group) => group.projectId));
    return groups[0].isFolder && others.size === 1 ? 1 : 0;
}

/** `{ git }` of a project: a folder and a repository of the same name are one project, and it has git. */
function gitOfProject(projectId, groups) {
    const told = groups.filter((group) => group.projectId === projectId && group.git).map((group) => group.git);
    if (told.length === 0) return {};
    return { git: told.includes("repo") ? "repo" : "none" };
}

/**
 * Spreads the distilled observations over the projects. Groups with the SAME projectId (two
 * worktrees of the same repo, for instance) become a single send, or the observation would go in twice.
 * An observation that cites a file of a BLOCKED group (`group.blocked`) goes to that group only:
 * it is never reassigned to another project, and its batch comes back marked `blocked`.
 * @returns {Array<{ projectId: string, observations: Array<object>, git?: string, blocked?: true }>} only projects with an observation
 */
function assignToRepos(distilled, groups) {
    const raw = Array.isArray(distilled) ? distilled : [];
    // `repos` only says where the observation goes: the API does not know the field.
    const list = raw.map((obs) => {
        const { repos: _repos, ...rest } = obs || {};
        return rest;
    });
    const attached = groups.map((group) => stripPrefix(files.attachFiles(withAbsoluteFiles(list, group.folder), displayTouched(group)), group.prefix));
    const buckets = new Map(groups.map((group) => [group.projectId, new Map()]));
    list.forEach((_, i) => {
        const withFiles = groups.map((_group, k) => k).filter((k) => hasFiles(attached[k][i]));
        const owners = withFiles.length ? withFiles : namedGroups(raw[i], groups);
        const blocked = owners.filter((k) => groups[k].blocked);
        // About a blocked repo → only there.
        for (const k of blocked.length ? blocked : owners.length ? owners : [defaultGroup(groups)]) {
            const bucket = buckets.get(groups[k].projectId);
            bucket.set(i, bucket.has(i) ? mergeFiles(bucket.get(i), attached[k][i]) : attached[k][i]);
        }
    });
    const blockedIds = new Set(groups.filter((group) => group.blocked).map((group) => group.projectId));
    return [...buckets]
        .filter(([, byIndex]) => byIndex.size > 0)
        .map(([id, byIndex]) => ({ projectId: id, observations: [...byIndex.values()], ...gitOfProject(id, groups), ...(blockedIds.has(id) ? { blocked: true } : {}) }));
}

/**
 * Sends each batch; what fails on network/5xx goes to the local queue instead of being lost.
 * The queue keeps only the payload: the API key and the URL stay out of it.
 * @returns {Promise<number>} how many batches went in or were kept
 */
async function ingestBatches({ batches, auth, send, store, sessionId, conflicts, trail = () => undefined }) {
    const owner = localStore.ownerOf(auth);
    let kept = 0;
    for (const batch of batches) {
        const { resolved, outcome, result } = await sendBatch({ batch, auth, send, store, owner, sessionId, conflicts });
        if (resolved) kept += 1;
        trail("ingest", { outcome, project: batch.projectId, count: batch.observations.length, ...result });
    }
    return kept;
}

/**
 * Sends one batch, or queues it on RETRY. `resolved` is true when it went in, was kept, or the
 * project is restricted or its name is not available (nothing to resend, and no server fallback).
 * @returns {Promise<{ resolved: boolean, outcome: string, result: object }>}
 */
async function sendBatch({ batch, auth, send, store, owner, sessionId, conflicts }) {
    // Restricted while the distillation ran (another hook learned it): the batch never leaves.
    if (isProjectBlocked(batch.projectId, { store, owner })) return { resolved: true, outcome: INGEST.RESTRICTED, result: {} };
    const payload = { ...batch, sessionId };
    let result = {};
    const outcome = outcomeOf(await send({ ...auth, ...payload, onResult: (seen) => (result = seen) }));
    if (outcome === INGEST.RESTRICTED) markRestricted(batch.projectId, { store, owner });
    if (outcome === INGEST.NAME_TAKEN) conflicts.add(batch.projectId);
    if (outcome !== INGEST.RETRY) return { resolved: outcome !== INGEST.REJECTED, outcome, result };
    // Checked again right before enqueueing: another hook may have marked the project
    // restricted while this request was in flight, and the queue must not get its file.
    if (isProjectBlocked(batch.projectId, { store, owner })) return { resolved: true, outcome: INGEST.RESTRICTED, result };
    const queued = store.enqueueIngest(batch.projectId, payload, { owner });
    return { resolved: Boolean(queued), outcome: queued ? "queued" : outcome, result };
}

// ── A session WITHOUT files: distill when the person recorded something, or on long work ──
//
// A decision made only in the conversation ("retention becomes 180 days") touches no file and
// used to be lost. But distilling EVERY session without files would bring back the noise of
// 16/10 (questions answered by grep turning into "facts") and a `claude -p` for every "hi". The
// filter is cheap, local, and only looks at what the PERSON wrote (not the assistant, which
// repeats the question's words):
//   · some user message carries an explicit "record this" marker (pt-BR or English), and
//   · the user's text adds up to at least MIN_CONVERSATION_CHARS: "ok, agreed" alone is nobody's
//     decision.
//
// Long work done only with commands counts too: an agent may read and search a whole repository
// through Bash and never use a file tool. Measured on 16/12/2026 over the 36 sessions of one
// machine that only ran commands in repositories: 9 had 1 to 7 of them, nearly all short questions
// or tests; the other 27 had 14 or more, nearly all long work, and were dropped.
// A session with no file, no marker, few commands and little stated still makes no call at all.
//
// Since 0.36.0 what the person STATED is enough, without a marker: a list of words only covers what
// someone foresaw, and a fact told in passing has none of them. Questions are taken out before counting
// (MIN_STATED_CHARS), so asking still costs nothing.
//
// Since 17/12/2026 a stretch with at least MIN_PART_CHARS of conversation goes to the extractor
// too, file or not: the extractor already answers an empty list when nothing is worth keeping
// (CAPTURE_RULES in the API). Before, a production `terraform apply` the person ran with `!` was
// dropped: no file, no marker, and the agent ran no command (docs/diagnostico-autor-e-captura-2026-12-17.md
// in the khala repository). Commands the person runs with `!` in a repository and MCP calls (other
// than Khala's own, which only read memory) count as work too.

// Commands in a repository from which a session without files is worth distilling.
const MIN_REPO_COMMANDS = 10;

// Conversation text (`role: text`, as the extractor reads it) from which a stretch without files is
// worth distilling. The same floor as a capture part: below it there is only "ok" and "thanks".
const MIN_STRETCH_CHARS = captureParts.MIN_PART_CHARS;

// Khala's own MCP tools: what they return is already memory, so calling them is not work to record.
const KHALA_MCP_TOOL = /^mcp__(plugin_khala_)?khala__/;

// Floor of user text (sum of their messages) for a marker or a save left waiting to be worth distilling.
const MIN_CONVERSATION_CHARS = 60;

// Floor of what the person stated (their messages without the questions) from which no marker is needed.
// About one sentence: "the minimum order for the interior went up, it is R$ 112 now" already changes a memory
// the team has. At 120 (0.36.0 before its release), 3 of 18 conversations written for the test never got to it.
const MIN_STATED_CHARS = 60;

// A change fits in less: "the newsletter now goes out at 9h50". One sentence from this floor on counts when it
// carries a sign of a fact: a word of change, a number or a name.
const MIN_TOLD_CHARS = 25;
const TELLS_A_FACT =
    /\b(agora|mud(ou|aram|amos|ei)|troc(ou|aram|amos|ei)|pass(ou|aram|amos|ei|a a)|vir(ou|aram)|sub(iu|iram|imos)|ca(iu|iram)|cort(ou|aram|amos|ei)|reduzi(u|ram|mos)?|aument(ou|aram|amos|ei)|deix(ou|aram|amos|ei)|sai(u|ram)|fech(ou|aram|amos|ei)|decidi(u|ram|mos)?|defini(u|ram|mos)?|proibi(u|ram|mos)?|nao \S+( \S+)? mais|(e|sao|is|are|es|son) (o |a |os |as |the |our |el |la )?(nov[oa]s?|new|nuev[oa]s?)|ahora|cambi(o|aron|amos|e)|ya no|now|no longer|any ?more|moved|changed|switched|dropped|became|went|stopped)\b|\d/;
// "The mugs come from Maple Press": a name after the first word says who does it. A greeting names the agent.
const NAMES_SOMEONE = /\p{L}[\p{L}\d]*[\s,]+(?:[^.!?]*\s)?(?!(?:Claude|Khala|I)\b)\p{Lu}\p{L}{2,}/u;
const ORDER_OR_THANKS =
    /^\W*((e|and|y|enfim|entao|so|just|please|por favor|agora|now|ahora|hey|oi|ok|certo|beleza|legal|ah|ta|valeu|(muito )?obrigad[oa]|thanks|thank you|gracias)[ ,]+)*((me|te|nos) )?(respond[aei]|quer[oi]|quiero|preciso|olh[ae]|vej[ae]|mostr[ae]|muestra|dig[ao]|diz|dime|list[ae] (os|as|o|a|todos)|expli(ca|que)|fa[cz]a?|haz|rod[ae]|confir[ae]|verifi(ca|que)|procur[ae]|abr[ae]|mand[ae]|d[ae]|cont[ae]|escrev[ae]|cri[ae]|corri[gj][ae]|traduz[a]?|resum[ae]|adicion[ae]|implement[ae]?|continu[ae]|suger[ei]|sugiere|ajud[ae]|give|answer|show me|list the|explain|tell me|write|fix|add|commit|run the|translate|summarize|what|how|qual|onde|como (e|eu|se|faz|faco)|entendi|got it)\b/;
// Short talks are read on a hint, so any "don't" near a verb of keeping leaves them out.
const ASKS_NOT_TO_KEEP =
    /\b(nao|nem|no|not|never|sem|sin|do not|don['’]?t)\b[^.!?\n]{0,25}\b(grav|salv|guard|registr|anot|memoriz|apunt|escrev|escrib|document|save|record|store|keep|write|note|log|remember)|\b(esquec[ae]|apag[ae]|olvida(lo)?|borra(lo)?|forget|delete (this|that|it)|to yourself)\b/;

// "This is to remember" markers. Text is compared lowercase and with accents folded, so the
// Portuguese patterns are written without accents.
const REMEMBER_MARKERS = [
    // Portuguese: "decided" (any form), "decision(s)", "record (this)", "agreed", "we agreed",
    // "from now on" (twice), "becomes".
    /\bdecid/,
    /\bdecis(ao|oes)\b/,
    /\bregistr(e|a|ar|em)\b/,
    /\bcombinad[oa]s?\b/,
    /\bcombinamos\b/,
    /\ba partir de agora\b/,
    /\bdaqui (pra|para) frente\b/,
    /\bpassa(m)? a ser\b/,
    // Spanish and English.
    /\bdecision\b/,
    /\bdecided\b/,
    /\bfrom now on\b/,
    /\bgoing forward\b/,
    /\bwe agreed\b/,
];

// More ways of asking, measured on 31/12/2026: 29 of 40 were dropped before the extractor. They share
// words with ordinary questions ("onde está definido…?", "qual função grava o log?"), so each one is
// the form of a request, and a sentence that ends in "?" does not count (see `asksToRemember`).
const REQUEST_MARKERS = [
    // "Note / keep / save / write down / document" + what: "anote:", "guarda isso", "salva no khala que".
    /\b(anot|guard|salv|grav|document|memoriz|apunt)(e|a|em|en)(:| (ai|isso|isto|esto|eso|que|na memoria|en la memoria|no khala)\b)/,
    /\b(lembre|lembrem|lembrar|recuerda|recuerden|recuerde)(:| (que|disso|disto|esto|eso)\b)/,
    /\blembra(:| (disso|disto)\b)/,
    /\b(bota|poe|coloca|deixa|deixe) (isso )?(na memoria|registrado)\b/,
    /\b(toma nota|ten en cuenta)\b/,
    /\bnao (se )?esque(ca|cam)\b/,
    /\bno (te )?olvid(es|en)\b/,
    // "We defined / settled / chose", "it stands", "the rule is", "as of today".
    /\b(definimos|fechamos|escolhemos|acordamos|quedamos en|batemos o martelo|fica valendo)\b/,
    /\bfic(a|ou) definid[oa]s?\b/,
    /\bvamos (usar|adotar)\b/,
    /\b(a regra|o padrao) (e|agora|passa)\b/,
    /\b(de agora em diante|a partir de (hoje|ahora|hoy)|de ahora en adelante)\b/,
    // English.
    /(^|[.!:\n] *|please )(note|remember)(:| (this|that)\b)/,
    /\bplease remember\b/,
    /\b(save|record|store) (this|that)(:| (in memory|to khala|as a)\b)/,
    /\b(make a note|keep in mind|let['’]?s go with|the rule is)\b/,
    /\bdon['’]?t forget\b/,
];

/** Normalizes for comparison: lowercase, no accents. */
function foldText(text) {
    return String(text || "")
        .normalize("NFD")
        .replace(/[̀-ͯ]/g, "")
        .toLowerCase();
}

/** The PERSON's messages in the transcript (.jsonl), text only: tool_result and the like stay out. */
function userUtterances(jsonl) {
    if (typeof jsonl !== "string") return [];
    return jsonl
        .split("\n")
        .map((line) => {
            try {
                const entry = JSON.parse(line);
                return entry && entry.type === "user" ? capture.textFromMessage(entry.message).trim() : "";
            } catch {
                return "";
            }
        })
        .filter((text) => text.length > 0);
}

// Khala's own `save_memory` and `correct_memory`: the plugin's connection, or a claude.ai connector (named by an id or `claude_ai_`).
const WRITE_MEMORY_TOOL = /^mcp__((plugin_khala_)?khala|claude_ai_khala\w*|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})__(save|correct)_memory$/i;

// The person does not want it saved: a bare "no" to the agent's question, or "don't save it" anywhere.
// "No" before a pause, in a short answer or in a set phrase: in Portuguese it also means "in the"
// ("no painel de faturas vale a mesma regra").
const BARE_NO = /^\W*(nao\b(?! (sei|entendi|lembro|achei|encontrei|consegui|vi)\b)|(no|nope)(\s*[,.!;:]|(\s+\S+){0,4}\s*$|\s+(need|way|please|thanks|thank you|thx|gracias|deixa)\b))/;
const DO_NOT_SAVE = [
    // The spoken Brazilian order ("não registra isso"). It is also the third person, so only where a clause starts with it.
    /(^|[.,;:!?\n] *|\b(mas|so|entao|por favor|ah) )(nao|nem) (me )?(vai )?((grava|salva|guarda|registra|anota|memoriza|escreve|documenta)r? (nem|ou|e nao) )?(grava|salva|guarda|registra|anota|memoriza|escreve|documenta)r? ((isso|isto|nada d(isso|isto))\b|(nada|ess[ea] \w+|est[ea] \w+)(?=\W*$| *[.,;!\n]| (ta|hein|viu|nao|por favor|em|aqui|ai|no|na)\b))/,
    /\b(do not|don['’]?t) (write (this|that|it) down|(note|log) (this|that|it))\b/,
    /\b(nao|nem|no) (grav|salv|guard|registr|anot|memoriz|apunt)(e|es|em|en) (isso|isto|nada|esto|eso)\b/,
    // Not a rule about something else: "definimos que o aplicativo não salve o token".
    /(?<!\b(decid|defini|combina|acord|fecha|regra)[^.,;:!?\n]{0,30}\bque (o|a|os|as|el|la|los|las) [^.,;:!?\n]{1,60} )\b(nao|nem|no) ((o|a|os|as|lo|la|los|las|me|nos) )?(grav|salv|guard|registr|anot|memoriz|apunt)(e|es|em|en)\b/,
    /\b(nao|no) (quero|quiero|precisa|preciso|hace falta) (que )?(grav|salv|guard|registr|anot)/,
    /\b(do not|don['’]?t) ((save|record|store|keep|remember|log|note),?( (or|and|nor))? (share )?){1,3}(this|that|it|any|anything)\b/,
    /\b(nao|no) (quero|quiero|e (para|pra)) (que )?(fique|ficar|quede) (grav|salv|guard|registr|anot)/,
    /\b(nao|no) (e|es|era) (para|pra) (grav|salv|guard|registr|anot|memoriz|apunt)/,
    // Only what points at the conversation: "o CVV não pode ser guardado" is a rule worth keeping.
    /\b(isso|isto|esto|eso) (nao|no) (se )?(deve|debe|pode|puede) (ser |se )?(grav|salv|guard|registr|anot|memoriz|apunt)/,
    /\bnever (save|record|store|keep) (this|that|it)(?! \w)/,
    /\b(this|that|it) (should not|shouldn['’]?t|must not|cannot|can['’]?t) be (saved|recorded|stored|kept)\b/,
    /\b(off the record|em off|fica entre nos|que quede entre nosotros|(so|fica) entre a gente|(keep|stays?) (this |that |it )?between us|just between us|(isso|isto|esto|eso|this|that)( aqui)? (e|es|is) (confidencial|sigiloso|segredo|secreto|confidential|private))\b/,
    // Keep it out of Khala, or from everyone.
    /\bkeep (this|that|it) (out of|off) (khala|(the )?(team['’]?s )?memory)\b/,
    /\b(isso|isto|esto|eso) (nao|no) (vai|entra|va) (pra|para|na|no|a|en|al)( la)? (memoria|khala)\b(?! d[aeo])/,
    /\bsem (grav|salv|guard|registr|anot)ar (isso|isto|nada d(isso|isto)|nada(?=\W*$|[,.;!]))/,
    /\b(melhor|prefiro|mejor|prefiero) (nao|no) (grav|salv|guard|registr|anot)ar( (isso|isto|esto|eso)\b|( nada)?(?=\W*$|[,.;!]))/,
    /\b(nao|no) (lo |la )?(quero|quiero|poe|ponha|coloca|coloque|bota|pongas|pon|deixa|deixe|adiciona|adicione) (isso |isto |esto |eso )?(no khala|en khala|(na|en la) memoria)(?! d[aeo])/,
    /\b(deixa|deixe|tira|tire|deja|mantenha|mantem) (isso |isto |esto |eso )?(fora|fuera) (da|do|de la|de) (memoria|khala)\b(?! d[aeo])/,
    /\b(do not|don['’]?t|never) (add|put|send) (this|that|it|any of this) (to|in|on|into) (khala|(the )?(team['’]?s )?memory)\b/,
    /\b(nao|no) (comenta|comente|conta|conte|fala|fale|espalha|espalhe|cuentes|comentes|digas) (isso |isto |esto |eso |nada )?(com|para|pra|a|con) (ninguem|nadie)\b/,
    /\b(do not|don['’]?t) (tell|share (this|that|it) with) (anyone|anybody)\b/,
];

/** The message blocks of a transcript line, or an empty list. */
function contentOf(line) {
    const { message } = parsedLine(line) || {};
    return message && Array.isArray(message.content) ? message.content.filter(Boolean) : [];
}

/** What a save is about: its arguments without the token, which the confirmed call repeats. */
function saveKey(input) {
    const { confirmationToken: _token, ...rest } = input || {};
    return JSON.stringify(rest);
}

// "Don't store it in the database": where the product keeps its data, a rule to remember. A file can also be where the
// agent writes, so it is not one of them, and for a log the sentence has to name what is stored ("esse campo no log"). In doubt, it stays a request not to keep.
const KEEPING =
    "\\b(nao|nem|no|sem|sin|never|do not|don['’]?t|(should|must|can) ?not|(shouldn|mustn|can)['’]?t)" +
    "( (me|se|lo|la|los|las|quero|quiero|precisa|e|es|era|pra|para|que|vai|va|deve|debe|pode|puede|ser|be)){0,4}" +
    " (grav|salv|guard|registr|anot|sav|stor|record|keep|kept|log|writ)\\w*";
const NAMED_DATA =
    "(o|a|os|as|el|la|los|las|the|ess[ea]s?|est[ea]s?|this|that|these|those)" +
    "( (?!(conversa|decis|inform|assunto|historia|papo|chat|conversation|talk|story))[\\w-]+){1,2}";
const IN_THE =
    " (no|na|nos|nas|num|numa|em|en|in|on|to|into)( (o|a|el|la|los|las|um|uma|un|una|the|an|our|your))?" +
    "( (?!(khala|team|memory|nenhum|nenhuma|ningun|ninguna|any|no)\\b)[\\w-]+)?";
const STORE =
    " (servidor(es)?|servers?|bancos?|base de da(d|t)os|databases?|db|discos?|disks?|cache|tabelas?|tablas?|tables?" +
    "|(local|session)?storage|cookies?|redis|bucket|navegador|browser)\\b";
const PRODUCT_RULE = new RegExp(
    `${KEEPING}( (isso|isto|esto|eso|this|that|it|${NAMED_DATA}))?${IN_THE}${STORE}|${KEEPING} ${NAMED_DATA}${IN_THE} logs?\\b`,
    "g"
);
const IS_PRIVATE = /\b(confiden[ct]ia|segredo|secret|pessoal|personal|privad|private|sigil|entre nos|between us)/;
const GOES_ON_TO_MEMORY = /\b(memoria|memory|khala|lugar|lado|ningun|nenhum|anywhere|any other|else)\b/;

/** The text without the rules about where the product stores things. */
function withoutProductRules(folded) {
    return folded.replace(PRODUCT_RULE, (rule, ...rest) => {
        const at = rest.find((part) => typeof part === "number");
        const before = folded.slice(Math.max(0, at - 200), at).split(/[.!?\n]/).pop();
        const after = folded.slice(at + rule.length, at + rule.length + 200).split(/[.!?\n]/)[0];
        return IS_PRIVATE.test(before) || IS_PRIVATE.test(after) || GOES_ON_TO_MEMORY.test(after) ? rule : " ";
    });
}

/** Did the person say to leave it out? */
const refusesSaving = (folded) => {
    const asked = withoutProductRules(folded);
    return DO_NOT_SAVE.some((marker) => marker.test(asked));
};

/** Follows one message block: a save left waiting, or one that went through. */
function followSave(block, waiting, confirming) {
    if (block.type === "tool_use" && WRITE_MEMORY_TOOL.test(block.name)) {
        waiting.add(saveKey(block.input));
        if (block.input && block.input.confirmationToken) confirming.set(block.id, saveKey(block.input));
    }
    if (block.type === "tool_result" && !block.is_error) waiting.delete(confirming.get(block.tool_use_id));
}

/**
 * Did the agent try to save or correct a memory that was never stored? The person asked for it, in whatever
 * words and language. Both tools only write on the call with the `confirmationToken`, and that call can
 * fail. When the person said no, it does not count.
 * @param {string} jsonl
 * @returns {{ isUnconfirmed: boolean, afterRefusal: string }} `afterRefusal`: the transcript from the last "no"
 *   to a save on, or all of it; what came before that "no" is not to be kept.
 */
function readSaves(jsonl) {
    if (typeof jsonl !== "string" || !/__(save|correct)_memory/.test(jsonl)) return { isUnconfirmed: false, afterRefusal: jsonl };
    const waiting = new Set();
    const confirming = new Map();
    const lines = jsonl.split("\n");
    let from = 0;
    for (const [index, line] of lines.entries()) {
        const answer = foldText(userUtterances(line)[0]);
        if (refusesSaving(answer)) return { isUnconfirmed: false, afterRefusal: "" };
        if (BARE_NO.test(answer) && waiting.size > 0) {
            waiting.clear();
            from = index;
        }
        for (const block of contentOf(line)) followSave(block, waiting, confirming);
    }
    return { isUnconfirmed: waiting.size > 0, afterRefusal: lines.slice(from).join("\n") };
}

const LEFT_OUT = "[left out: the person asked not to keep it]";
// The order is about the conversation, not about what the product stores ("não salve o CVV").
const ABOUT_THE_TALK = /\b(isso|isto|ess[ea]s?|est[ea]s?|(pra|para) (grav|salv|guard|registr|anot)\w*|fi(que|car) (grav|salv|guard|registr|anot)\w*|d[ie]sso|nada|aqui|esto|eso|lo|this|that|it|anything|memoria|memory|khala|ninguem|nadie|anyone|anybody|off the record|em off|entre (nos|a gente|nosotros)|between us)\b|\b(nao|no) \S+\W*$/;
const ORDER_AT_START = /^\W*((mas|e|por favor|please|but|ah|so|entao|((isso|isto|esto|eso|this|that|it) ?)?(e|es|is|['’]s) (confidencial|confidential|segredo|secreto|pessoal|personal|privado|private|sigiloso))[ ,]+)*(nao|nem|no|do not|don['’]?t|never|melhor|mejor|prefiro|prefiero|isso|this|that)\b/;

// The whole sentence is the order: "não grava."
const LONE_ORDER = /^\W*(por favor[ ,]+)?(so )?(nao|nem) (me )?(grav|salv|guard|registr|anot)[a-z]{1,2}( (nao|ta|por favor))?\W*$/;

function isRefusal(sentence) {
    const folded = foldText(sentence);
    return LONE_ORDER.test(folded) || (refusesSaving(folded) && ABOUT_THE_TALK.test(folded));
}

// The agent's last question was about keeping it in the memory, not about a file or the product's data: then a bare "no" is the order.
const KEPT_THING = "(decisao|informacao|regra|aprendizado|fato|decision|informacion|information|fact|rule|learning)";
const ASKS_TO_KEEP = new RegExp(
    [
        "(?<!\\b(em|en|in) )\\b(memoria|memory|khala)\\b[^.!?\\n]*\\?\\W*$",
        "\\b(grav|salv|guard|registr|anot|save|store|record)[a-z]*( (isso|isto|esto|eso|this|that|it))?" +
            `( (ess[ea]|est[ea]|the|a|o))?( ${KEPT_THING})?( (como|as)( (uma?|an?))? ${KEPT_THING})?( (em|en|in) (memoria|memory))?\\W*\\?\\W*$`,
        "\\bkeep (this|that|it) in memory\\W*\\?\\W*$",
    ].join("|")
);
// The question is at the end, and the whole of a long answer would cost seconds.
const LAST_QUESTION_CHARS = 600;
const textOf = ({ entry } = {}) => (entry && entry.message ? foldText(capture.textFromMessage(entry.message)) : "");

/** Is this message of the person a "no" to the agent's offer to keep what was said? */
function isNoToKeeping(entries, index) {
    const { entry } = entries[index];
    if (!entry || entry.type !== "user" || !BARE_NO.test(textOf(entries[index]))) return false;
    const asked = entries.slice(0, index).reverse().find((item) => textOf(item).trim());
    return Boolean(asked && asked.entry.type === "assistant" && ASKS_TO_KEEP.test(textOf(asked).trim().slice(-LAST_QUESTION_CHARS)));
}

/** Sentences and what separates them, so that joining gives the text back. */
const splitSentences = (text) => text.split(/((?<=[.!?])\s+|\n+)/);

const distinctiveWords = (text) => new Set(foldText(text).match(/\d+(?:[.,]\d+)*%?|[a-z]{5,}/g) || []);

/** Does the agent's sentence repeat what was taken out? A number, or two of its words. */
function echoes(sentence, removed) {
    const shared = [...distinctiveWords(sentence)].filter((word) => removed.has(word));
    return shared.some((word) => /\d/.test(word)) || shared.length > 1;
}

/** The transcript entry with each of its texts changed. */
function mapTexts(entry, change) {
    const { content } = entry.message;
    const changed = typeof content === "string" ? change(content) : content.map((block) => (block && block.type === "text" ? { ...block, text: change(block.text || "") } : block));
    return { ...entry, message: { ...entry.message, content: changed } };
}

/**
 * The transcript (.jsonl) without what the person asked not to keep: the sentence with the order, the one before it when the
 * order comes by itself ("não registra isso."), and what the agent repeated of it. A session that touched files is always
 * read, and telling the extractor about the request did not work (01/01/2027: the fact was kept in 6 of 6 runs).
 * @param {string} jsonl
 * @returns {string}
 */
function withoutRefused(jsonl) {
    if (typeof jsonl !== "string") return jsonl;
    const entries = jsonl.split("\n").map((line) => ({ line, entry: parsedLine(line) }));
    const noToKeeping = new Set(entries.filter((_item, index) => isNoToKeeping(entries, index)));
    if (noToKeeping.size === 0 && !userUtterances(jsonl).flatMap(splitSentences).some(isRefusal)) return jsonl;
    const removed = new Set();
    let hasPendingOrder = false;
    const leaveOut = (sentence) => {
        distinctiveWords(sentence).forEach((word) => removed.add(word));
        return LEFT_OUT;
    };
    // From the last sentence to the first: an order reaches back to what was said before it, in this message or the previous one.
    const changeSaid = (text) => {
        let isPastShort = false;
        const changed = splitSentences(text)
            .reverse()
            .map((sentence) => {
                if (!sentence.trim()) return sentence;
                const isOrder = isRefusal(sentence);
                if (!isOrder && !hasPendingOrder) return sentence;
                // "Registre." says nothing by itself: the order reaches past it, within the same message.
                isPastShort = !isOrder && sentence.trim().length < MIN_TOLD_CHARS;
                hasPendingOrder = isPastShort || (isOrder && ORDER_AT_START.test(foldText(sentence)));
                return leaveOut(sentence);
            })
            .reverse()
            .join("");
        if (isPastShort) hasPendingOrder = false;
        return changed;
    };
    const hasText = ({ entry }, type) => Boolean(entry && entry.type === type && entry.message && (typeof entry.message.content === "string" || Array.isArray(entry.message.content)));
    const said = entries
        .reverse()
        .map((item) => {
            if (!hasText(item, "user")) return item;
            const entry = mapTexts(item.entry, changeSaid);
            if (noToKeeping.has(item)) hasPendingOrder = true;
            return { ...item, entry };
        })
        .reverse();
    const changeReply = (text) => splitSentences(text).map((sentence) => (sentence.trim() && echoes(sentence, removed) ? LEFT_OUT : sentence)).join("");
    const written = ({ line, entry }) => (entry && entry.message ? JSON.stringify(entry) : line);
    return said.map((item) => written(hasText(item, "assistant") ? { ...item, entry: mapTexts(item.entry, changeReply) } : item)).join("\n");
}

/** The compaction summary and the notes Claude Code writes as a user message: nobody typed them. */
const isTyped = (line) => {
    const entry = parsedLine(line) || {};
    return !entry.isCompactSummary && !entry.isMeta;
};

/**
 * The sentences the person stated in a message: without what comes in a tag (a `!` command and its output, a
 * reminder, the file open in the editor), the interruption notice, a line that is a lone path or URL,
 * and the questions. A sentence only ends at a mark followed by a space, so the dot of `gate.js` does not.
 */
const sentencesIn = (text) =>
    text
        .replace(/<([\w-]+)[^>]*>[\s\S]*?<\/\1>/g, " ")
        .replace(/^\[request interrupted[^\]]*\]\s*$/gim, "")
        .replace(/^\s*(?:[-*]\s+)?\S+\s*$/gm, "")
        .split(/(?<=[.!?])\s+|\n+/)
        .filter((sentence) => !sentence.trim().endsWith("?"));

const lengthOf = (sentences) => sentences.join(" ").trim().length;

/** Did the person state enough for the extractor to decide? Never when they said to leave something out. */
function statesEnough(jsonl) {
    const said = userUtterances(jsonl.split("\n").filter(isTyped).join("\n"));
    if (said.map(foldText).some(refusesSaving)) return false;
    const sentences = said.flatMap(sentencesIn);
    if (lengthOf(sentences) >= MIN_STATED_CHARS) return true;
    const isFact = (sentence) => TELLS_A_FACT.test(foldText(sentence)) || NAMES_SOMEONE.test(sentence);
    const isTold = (sentence) => sentence.trim().length >= MIN_TOLD_CHARS && isFact(sentence) && !ORDER_OR_THANKS.test(foldText(sentence));
    return sentences.some(isTold) && !said.map(foldText).some((text) => ASKS_NOT_TO_KEEP.test(text));
}

/** Does the text ask to keep something, or state a decision? Questions only count for the older markers. */
function asksToRemember(text) {
    const folded = foldText(text);
    // The "registre" of "não registre" is no request; a "decidimos" next to it still counts.
    const asked = DO_NOT_SAVE.reduce((rest, marker) => rest.replace(marker, " "), folded);
    if (REMEMBER_MARKERS.some((marker) => marker.test(asked))) return true;
    if (refusesSaving(folded)) return false;
    const stated = folded.replace(/,? (ok|okay|certo|ta|right|vale)\?/g, ".").replace(/(?<![^.!?\n])[^.!?\n]*\?/g, " ").trim();
    return REQUEST_MARKERS.some((marker) => marker.test(stated));
}

/**
 * Is a session that touched no file worth distilling? Only when the person's text passes the floor
 * and carries a "record this" marker (see the block above), states enough by itself, or led the agent to
 * a save nobody confirmed. The last two not when one of its repositories is restricted: what belongs
 * there could be stored in an open one.
 * @param {string} jsonl
 * @param {{ blocked?: boolean }} [session]
 * @returns {boolean}
 */
function conversationWorthDistilling(jsonl, { blocked = false } = {}) {
    const said = userUtterances(jsonl);
    const total = said.reduce((sum, text) => sum + text.length, 0);
    const isLongEnough = total >= MIN_CONVERSATION_CHARS;
    if (isLongEnough && said.some(asksToRemember)) return true;
    if (blocked) return false;
    const { isUnconfirmed, afterRefusal } = readSaves(jsonl);
    return (isLongEnough && isUnconfirmed) || statesEnough(afterRefusal);
}

/**
 * Did the session run enough commands in repositories to be long work, not a short question? Never
 * when one of its repositories is restricted: commands leave no file, so an observation about that
 * repository could be stored in an open one.
 */
function commandsWorthDistilling({ jsonl, cwd, env, deps, blocked }) {
    if (blocked) return false;
    const rootOf = deps.rootOf || files.findRepoRoot;
    const folder = sessionRepos.isFolderSession(cwd, env, rootOf) ? { folder: cwd } : {};
    // The count takes the person's `!` commands too (`callsOf` in session-repos.js).
    const commands = sessionRepos.countRepoCommands(jsonl, cwd, { rootOf, ...folder });
    return commands + otherWork(jsonl).mcp >= MIN_REPO_COMMANDS;
}

/**
 * The work a transcript did besides `Bash`: commands the person ran with `!` (Claude Code records them
 * as a user message that starts with `<bash-input>`; the count of work takes them from
 * `countRepoCommands`, which knows their repository, so `shell` here is for diagnosis) and MCP calls,
 * Khala's own left out.
 * @param {string} jsonl
 * @returns {{ shell: number, mcp: number }}
 */
function otherWork(jsonl) {
    const counted = { shell: 0, mcp: 0 };
    if (typeof jsonl !== "string") return counted;
    for (const line of jsonl.split("\n")) {
        // Cheap filter before parsing: tool results can be megabytes.
        const entry = line.includes("<bash-input>") || line.includes('"mcp__') ? parsedLine(line) : null;
        if (!entry) continue;
        if (entry.type === "user" && capture.textFromMessage(entry.message).trimStart().startsWith("<bash-input>")) counted.shell += 1;
        if (entry.type === "assistant") counted.mcp += mcpCalls(entry.message);
    }
    return counted;
}

/** The JSON of a transcript line, or null when it is broken (the transcript is written as it goes). */
function parsedLine(line) {
    try {
        return JSON.parse(line);
    } catch {
        return null;
    }
}

/** MCP calls in an assistant message, Khala's own left out. */
function mcpCalls(message) {
    const content = message && message.content;
    if (!Array.isArray(content)) return 0;
    const isOther = (block) => Boolean(block) && block.type === "tool_use" && typeof block.name === "string" && block.name.startsWith("mcp__") && !KHALA_MCP_TOOL.test(block.name);
    return content.filter(isOther).length;
}

/**
 * Is the stretch long enough for the extractor to decide? Never when one of the session's repositories
 * is restricted, for the reason `commandsWorthDistilling` gives. The summary Claude Code writes when it
 * compacts does not count: it retells what was already distilled.
 * @param {string} jsonl - the stretch
 * @param {boolean} blocked
 */
function stretchWorthDistilling(jsonl, blocked) {
    return !blocked && stretchChars(jsonl) >= MIN_STRETCH_CHARS;
}

/** Characters of the stretch as the extractor reads it, without the compaction summary. */
function stretchChars(jsonl) {
    if (typeof jsonl !== "string") return 0;
    const isSummary = (line) => line.includes("isCompactSummary") && (parsedLine(line) || {}).isCompactSummary === true;
    return capture.extractTranscript(jsonl.split("\n").filter((line) => !isSummary(line)).join("\n")).length;
}

/**
 * Touched a file, recorded something, worked at length, or talked long enough for the extractor to
 * decide? Only then a `claude -p` is worth it.
 */
function sessionWorthDistilling(groups, { jsonl, cwd, env, deps, blocked }) {
    return (
        groups.some((group) => files.touchedAny(group.touched)) ||
        conversationWorthDistilling(jsonl, { blocked }) ||
        stretchWorthDistilling(jsonl, blocked) ||
        commandsWorthDistilling({ jsonl, cwd, env, deps, blocked })
    );
}

/**
 * Marks the groups whose project is blocked for the account, or whose name the API refused in this
 * session (`blocked: true`). They stay in the
 * list: attribution needs them, so an observation about a blocked repo lands there (and is
 * discarded) instead of falling back to the session's project.
 */
function markBlocked(groups, { store, owner, conflicts }) {
    return groups.map((group) => {
        if (isProjectBlocked(group.projectId, { store, owner })) return { ...group, blocked: true, reason: INGEST.RESTRICTED };
        return conflicts.has(group.projectId) ? { ...group, blocked: true, reason: INGEST.NAME_TAKEN } : group;
    });
}

/**
 * Resends the queue of the open projects before the session (the queue keeps the order of the
 * sessions). Returns true when the session's project is blocked, from the start or because the
 * drain got a 404 PROJECT_RESTRICTED.
 */
async function drainOrSkip({ store, owner, projectId, groups, auth, send, trail, conflicts }) {
    const open = groups.filter((group) => !group.blocked);
    if (!groups[0].blocked) await drainPending({ store, projectIds: open.map((group) => group.projectId), auth, send, conflicts, trail });
    return skipIfBlocked(projectId, { store, owner, trail, conflicts });
}

/** Is the project blocked (see `markBlocked`)? Then the trail gets the reason and the caller stops. */
function skipIfBlocked(projectId, { store, owner, trail, conflicts }) {
    const restricted = isProjectBlocked(projectId, { store, owner });
    if (!restricted && !conflicts.has(projectId)) return false;
    trail("skip", { outcome: restricted ? INGEST.RESTRICTED : INGEST.NAME_TAKEN, project: projectId });
    return true;
}

/**
 * Distills the new part of the transcript once and ingests the result per repository. Every
 * path that cannot deliver ends in `handOff` (the server fallback).
 * @returns {Promise<void>}
 */
async function distillSession({ env, deps, event, jsonl, transcript, auth, readFile, handOff, trail, part = {} }) {
    const cwd = files.projectRoot(event, env);
    const withSubagents = [jsonl, ...subagentTranscripts(event.transcript_path, { readdir: deps.readdir, readFile, stat: deps.stat })].join("\n");
    const projectId = await learnSessionProjects({ jsonl: withSubagents, cwd, env, deps });
    if (!projectId || !auth) {
        trail("skip", { outcome: "handoff", reason: projectId ? "no credential" : "no project" });
        return handOff();
    }

    // No access to a restricted project: no distillation, no queue, no server fallback.
    const store = deps.store || localStore;
    const owner = localStore.ownerOf(auth);
    const conflicts = sessionConflicts(event.session_id, auth, deps.seenOpts);

    // The files the session touched, PER REPOSITORY: the model attributes each observation to
    // some of them, and `attachFiles` drops any path outside the list (it is the read gate's key).
    const groups = markBlocked(repoGroups({ jsonl: withSubagents, cwd, projectId, env, deps }), { store, owner, conflicts });
    const send = deps.postIngest || postIngest;
    if (await drainOrSkip({ store, owner, projectId, groups, auth, send, trail, conflicts })) return undefined;
    const keepAlive = part.keepAlive || (() => undefined);
    keepAlive();
    // A session that read or edited no file (a question answered by grep) does not become memory:
    // measured on 16/10, each one produced 1–2 nearly identical observations, and an ambiguous
    // answer ("40") became a "fact" that fed the following answers.
    // EXCEPT when the person recorded something in the conversation (see `conversationWorthDistilling`):
    // the benchmark of 20/10 lost a retention decision that never touched a file. And EXCEPT when
    // it ran many commands in repositories (see MIN_REPO_COMMANDS). And EXCEPT when the stretch has
    // MIN_STRETCH_CHARS of conversation: then the extractor decides (since 0.19.2).
    // Only the MAIN agent decides whether distilling is worth it: what a subagent read widens the
    // file list, but alone it does not pay for a `claude -p` (not measured).
    // A repeated error counts too: it is what the error recall needs to find later.
    // The error counts are the session's; a part only takes the errors that show up in its own
    // stretch (they have a sample there), or one early error would make every later part "worth it"
    // and repeat the same block in each prompt. The same for a conversation that went quiet and goes on.
    const errors = sessionErrors(event.session_id, deps, jsonl, { stretchOnly: Boolean(part.goesOn) });
    const mainGroups = repoGroups({ jsonl, cwd, projectId, env, deps });
    const blocked = groups.some((group) => group.blocked);
    if (!sessionWorthDistilling(mainGroups, { jsonl, cwd, env, deps, blocked }) && !errorAloneWorthDistilling(errors)) {
        return skipUnworthy({ part, trail, projectId, lostChars: stretchChars(jsonl), blocked });
    }
    const since = sessionCommits.stretchStart(jsonl);
    return distillAndIngest({ env, deps, event, transcript, auth, groups, errors, send, store, conflicts, handOff, trail, keepAlive, since });
}

/**
 * A stretch not worth a `claude -p`. A part is judged with what comes after it (a design talk now,
 * the files it leads to in the next turns): its stretch stays for the next part or for SessionEnd.
 * The last stretch (PreCompact, SessionEnd) is never read again, so its trail says how many
 * characters of conversation were left out (`lostChars`, counted after the cap of `extractTranscript`):
 * a drop is never silent. A conversation that only went quiet may go on: its stretch stays too.
 */
function skipUnworthy({ part, trail, projectId, lostChars, blocked }) {
    const reason = blocked ? "restricted repository, no file touched" : "no file touched, few commands, little stated, short stretch";
    if (!part.goesOn) {
        trail("skip", { outcome: "not worth", project: projectId, reason, lostChars });
        return undefined;
    }
    trail("skip", { outcome: "deferred", project: projectId, reason });
    part.defer();
    return undefined;
}

/** The single `claude -p` of the session, then one ingest per project. */
async function distillAndIngest({ env, deps, event, transcript, auth, groups, errors, send, store, conflicts, handOff, trail, keepAlive = () => undefined, since = NaN }) {
    // ONE distillation for the whole session, not one per repository: each `claude -p` costs.
    const filesBlock = files.filesPromptBlock(promptTouched(groups));
    const closingBlock = reposPromptBlock(groups);
    const errorsBlock = errorsPromptBlock(errors);
    const report = (how) => trail("local", { project: groups[0].projectId, ...how });
    // The server infers for ONE project: the only repository of a folder session, when there is one.
    const only = defaultGroup(groups);
    const watch = watchSession({ auth, env, store, groups, home: groups[only].projectId, cwd: files.projectRoot(event, env), sessionId: event.session_id, deps, trail });
    const distilled = (deps.distill || distillLocally)({ transcript, env, exec: deps.exec, filesBlock, errorsBlock, ...(closingBlock ? { closingBlock } : {}), ...watch.ask, report });
    keepAlive();
    // Before anything that ends the work: a session may have an alert and no observation.
    await watch.report();
    const blocked = groups.some((group) => group.blocked);
    const toServer = () => handOff(only ? { projectId: groups[only].projectId, git: groups[only].git } : {});
    // The distillation failed (no CLI, no subscription, timeout) → old path (the server's LLM).
    // Not when the session touched a blocked repo: the raw transcript carries it.
    if (!Array.isArray(distilled)) return blocked ? skipRestricted(groups, trail) : toServer();
    // It ran and found nothing durable: the transcript does not leave the machine.
    if (distilled.length === 0) return undefined;
    const assigned = assignToRepos(keepKnownConcepts(distilled, errors), groups);
    // A blocked repo's batch is dropped here: never sent, never queued.
    const wantsBranch = () => (deps.isOn || memorySettings.isOn)("costByBranch", env, auth);
    const batches = withCommits(assigned.filter((batch) => !batch.blocked), groups, { cwd: files.projectRoot(event, env), since, wantsBranch });
    if (batches.length === 0) {
        if (assigned.length > 0) return skipRestricted(groups, trail);
        trail("assign", { outcome: "handoff", reason: "no observation kept" });
        return toServer();
    }

    const kept = await ingestBatches({ batches, auth, send, store, sessionId: event.session_id, conflicts, trail });
    // Fallback only when NOTHING went in or was kept: if one repo accepted (or was queued),
    // resending the raw transcript to the cwd's project would duplicate what was already stored.
    // Not when the session touched a blocked repo: the raw transcript carries it.
    if (kept === 0) return blocked ? skipRestricted(groups, trail) : toServer();
    return undefined;
}

/**
 * Each batch with the commits made in its repository during the stretch (session-commits.js), when
 * there is any: the API links them to its observations. Two working folders of the same project
 * (worktrees) each have their own HEAD log, so their commits are joined, without repeats. A folder
 * session's home is no repository and gives none.
 * @param {Array<object>} batches - from `assignToRepos`, none blocked
 * @param {Array<object>} groups - from `repoGroups`
 * @param {{ cwd: string, since: number, wantsBranch: () => boolean }} window - `wantsBranch`: the org
 *   asked for the cost by branch (asked only when there is a stretch to read)
 * @returns {Array<object>}
 */
function withCommits(batches, groups, { cwd, since, wantsBranch }) {
    if (!Number.isFinite(since) || batches.length === 0) return batches;
    const byProject = commitsByProject(groups, { cwd, since, withBranch: wantsBranch() });
    return batches.map((batch) => {
        const commits = [...(byProject.get(batch.projectId) || new Map()).values()].slice(-sessionCommits.MAX_COMMITS);
        return commits.length ? { ...batch, commits } : batch;
    });
}

/** The commits of each project's working folders, by sha (two worktrees of a project are joined). */
function commitsByProject(groups, { cwd, since, withBranch }) {
    const byProject = new Map();
    for (const group of groups) {
        const root = group.prefix || (group.isFolder ? "" : cwd);
        if (!root || group.blocked) continue;
        const known = byProject.get(group.projectId) || new Map();
        for (const commit of sessionCommits.commitsOf(root, since, { withBranch })) if (!known.has(commit.sha)) known.set(commit.sha, commit);
        byProject.set(group.projectId, known);
    }
    return byProject;
}

/** Everything distilled was about blocked repos: nothing goes out, not even the server fallback. */
function skipRestricted(groups, trail) {
    const first = groups.find((group) => group.blocked);
    trail("skip", { outcome: (first && first.reason) || INGEST.RESTRICTED, project: first && first.projectId });
    return undefined;
}

/** A part dispatched at the end of a turn (Stop), as opposed to PreCompact or SessionEnd. */
function isPart(event) {
    return event.hook_event_name === "Stop";
}

/** A conversation that went quiet under a host that opens the agent once per message (agent-idle.js). */
function isIdle(event) {
    return event.hook_event_name === agentIdle.IDLE_EVENT;
}

/**
 * Takes this session's worker lock. A part gives up at once when another worker holds it (the
 * next turn tries again); PreCompact and SessionEnd wait for it, up to LOCK_WAIT_HOLDERS times the
 * stale age (a part, then another waiter); `tryLock` takes over a lock gone stale.
 * @returns {Promise<({ release: Function, touch: Function }|null)>} the lock, or null when not taken
 */
async function acquireSessionLock(sessionId, { wait, env, deps }) {
    if (!deps.tmpDir) ensurePrivateTmpDir();
    const lockDir = `${sessionSeen.seenPath(sessionId, "distill-run", deps.tmpDir || privateTmpDir())}.lock`;
    const staleMs = distillTimeoutMs(env) + LOCK_MARGIN_MS;
    const deadline = Date.now() + (wait ? LOCK_WAIT_HOLDERS * staleMs + LOCK_POLL_MS : 0);
    for (;;) {
        if (tryLock(lockDir, staleMs)) return { release: () => unlock(lockDir), touch: () => touch(lockDir) };
        if (Date.now() >= deadline) return null;
        await new Promise((resolve) => setTimeout(resolve, deps.lockPollMs || LOCK_POLL_MS));
    }
}

/** The raw hook event: injected by tests, read from stdin otherwise. */
function readInput(deps) {
    return typeof deps.input === "string" ? Promise.resolve(deps.input) : capture.readStdin(process.stdin);
}

/** The part of the transcript not distilled yet, and the file size it reaches (unknown when injected). */
function readNewPart(event, deps, readFile) {
    // PreCompact and SessionEnd both distill: the second one only reads what came after the
    // first, or the same conversation would be ingested twice.
    const read = deps.readFile
        ? { text: readFile(event.transcript_path), size: undefined }
        : readTranscriptFrom(event.transcript_path, distilledOffset(event.session_id, deps));
    return { size: read.size, ...withoutMinutes(read.text, { sessionId: event.session_id, transcriptPath: event.transcript_path }, deps) };
}

/** Nothing to distill. What was left out as meeting minutes is passed over for good: no later turn reads it again. */
function passOver(progress, { isCut, size }) {
    progress.trail("start", isCut ? { outcome: "skipped", reason: "meeting minutes" } : { outcome: "nothing new" });
    if (isCut) progress.processed = size;
}

/**
 * The work on one event. `progress` is this run's record, shared with `run`: `sessionId`,
 * `processed` (the transcript offset reached, cleared when the part must be retried) and `trail`
 * (the audit trail, tagged with the session once it is known). `run` reads it after a throw too.
 * @returns {Promise<unknown>}
 */
async function distillEvent(env, deps, progress) {
    const auth = capture.resolveAuth(env);
    // Transcripts are read up to their last MAX_TRANSCRIPT_BYTES (also on the fallback path).
    const readFile = deps.readFile || ((p) => readTail(p));
    const fallback = deps.fallback || capture.run;
    const raw = await readInput(deps);
    const event = raw ? JSON.parse(raw) : null;
    if (!event || !event.transcript_path) {
        progress.trail("start", { outcome: "handoff", reason: "no transcript path" });
        return fallback(env, { input: raw, readFile, timeoutMs: SERVER_INFERENCE_TIMEOUT_MS });
    }
    progress.sessionId = event.session_id;
    progress.trail = trailOf(env, deps, event.session_id);
    const { trail } = progress;
    progress.lock = await acquireSessionLock(event.session_id, { wait: !isPart(event), env, deps });
    if (!progress.lock) {
        trail("skip", { outcome: "busy", reason: "another worker holds the session" });
        progress.hasFailed = true;
        return undefined;
    }
    // Under the lock, a part checks again: a worker that finished meanwhile moved the offset.
    let check;
    if (isPart(event)) {
        check = captureParts.partDue(event, env, deps);
        if (!check.due) {
            trail("skip", { outcome: "not due", reason: check.reason });
            return undefined;
        }
        // Recorded before the work: a part that fails is not tried again on every turn.
        captureParts.recordAttempt(event.session_id, check, deps);
    }

    const { text: jsonl, size, isCut } = readNewPart(event, deps, readFile);
    const kept = withoutRefused(jsonl);
    const transcript = capture.extractTranscript(kept);
    progress.isCut = isCut;
    if (!transcript) {
        passOver(progress, { isCut, size });
        return undefined;
    }
    trail("start", { outcome: "read" });
    // From here on every path ends the work for this part of the transcript (sent, queued,
    // handed to the server fallback or found not worth keeping). Only a throw leaves it to retry.
    progress.processed = size;
    // The server fallback reads the transcript itself: hand it the same new part, not the file.
    const readNew = (file) => (file === event.transcript_path ? kept : readFile(file));
    // The fallback swallows its own failures: the part counts as done only when it delivered,
    // or the next run (SessionEnd after PreCompact) would skip a part the server never got.
    const handOff = async (target = {}) => {
        trail("handoff", { outcome: "server inference" });
        if ((await fallback(env, { input: raw, readFile: readNew, timeoutMs: SERVER_INFERENCE_TIMEOUT_MS, ...target })) !== true) {
            progress.processed = undefined;
            progress.hasFailed = true;
        }
    };
    const part = {
        // More of the conversation may come: what is left out now is read with it.
        goesOn: isPart(event) || isIdle(event),
        keepAlive: progress.lock.touch,
        defer: () => {
            progress.processed = undefined;
            captureParts.recordAttempt(event.session_id, { ...check, deferred: true }, deps);
        },
    };
    return distillSession({ env, deps, event, jsonl, transcript, auth, readFile, handOff, trail, part });
}

/**
 * The hook's flow: reads the event, extracts the transcript, distills LOCALLY and sends the
 * result. Without a usable distillation, hands off to `session-capture` (raw transcript → the
 * server's LLM), keeping the behaviour for whoever has no subscription.
 * @param {object} [env=process.env]
 * @param {object} [deps] - `input`, `readFile`, `exec`, `postIngest`, `fallback`, `store`, `audit` (tests);
 *   `onOutcome`: told `failed` when the stretch is still to be read, so agent-idle.js tries again
 * @returns {Promise<void>}
 */
async function run(env = process.env, deps = {}) {
    if (capture.isInsideDistill(env)) return undefined;
    const progress = { sessionId: undefined, processed: undefined, lock: null, trail: trailOf(env, deps) };
    try {
        await distillEvent(env, deps, progress);
    } catch (error) {
        // Silence: the end of the session must never break because of the memory.
        // Only the error's code or name: a message can carry a path or a piece of the event.
        progress.trail("error", { outcome: "failed", reason: audit.errorLabel(error) });
        progress.processed = undefined;
        progress.hasFailed = true;
    } finally {
        if (progress.processed !== undefined && progress.isCut) closeSession(progress.sessionId, deps);
        if (progress.processed !== undefined) recordDistilled(progress.sessionId, progress.processed, deps);
        // After the offset is recorded: the next worker must start from it.
        if (progress.lock) progress.lock.release();
        if (deps.onOutcome) deps.onOutcome({ outcome: progress.hasFailed ? "failed" : "done" });
    }
    return undefined;
}

/**
 * The detached worker. Under a host that opens Claude Code once per message (KHALA_IDLE_MINUTES), a
 * SessionEnd only ends a turn: a part goes when it is due, and the rest waits, read together, for the
 * conversation to stay quiet. Without the host's variable, the work runs once, as it always did.
 * @param {string} input - the hook's raw event
 * @param {object} [env=process.env]
 * @param {object} [deps] - those of `run`, and `idle`: those of agent-idle.js `follow`
 * @returns {Promise<void>}
 */
async function work(input, env = process.env, deps = {}) {
    const given = parsedLine(input);
    const event = agentIdle.turnEnd(given, env);
    if (event === given) return run(env, { ...deps, input });
    const at = Date.now();
    await run(env, { ...deps, input: JSON.stringify(event) });
    const capture = (idle, _adapter, _env, { onOutcome }) => run(env, { ...deps, input: JSON.stringify(idle), onOutcome });
    await agentIdle.follow(event, { name: "claude", idleMs: agentIdle.idleMsOf(env) }, env, { capture, at, ...deps.idle });
    return undefined;
}

/**
 * THE HOOK ONLY DISPATCHES: a DETACHED process does the distillation.
 *
 * Claude Code gives SessionEnd 1.5 s by default (`CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS`) and
 * kills the hook after that. The distillation takes ~25 s (one `claude -p`): it NEVER finished,
 * and the end-of-session memory was never stored. Measured on 16/10/2026: the same session, with
 * the limit at 90 s, stored the observation; with the default, nothing.
 *
 * The hook writes the event to a temporary file, starts `node session-distill.js` detached
 * (`KHALA_DISTILL_WORKER=1`) and returns at once. The detached process outlives Claude Code and
 * does the usual work (`run`). It is claude-mem's design: the hook enqueues, another process works.
 * @param {string} raw - the hook's raw event
 * @param {object} [deps] - `spawn`, `writeFile`, `tmpDir` (tests)
 * @returns {(string|null)} the event file, or null when nothing was dispatched
 */
function dispatch(raw, deps = {}) {
    if (!raw) return null;
    // `wx`: never follow or overwrite a file someone else planted under the same name.
    const writeFile = deps.writeFile || ((p, text) => fs.writeFileSync(p, text, { encoding: "utf8", mode: 0o600, flag: "wx" }));
    const dir = deps.tmpDir || ensurePrivateTmpDir();
    const file = path.join(dir, `${DISTILL_EVENT_PREFIX}${process.pid}-${Date.now()}.json`);
    writeFile(file, raw);
    const child = (deps.spawn || spawn)(process.execPath, [__filename], {
        detached: true,
        stdio: "ignore",
        env: { ...process.env, KHALA_DISTILL_WORKER: "1", KHALA_DISTILL_EVENT_FILE: file },
    });
    if (child && typeof child.unref === "function") child.unref();
    trailOf(process.env, deps, sessionOf(raw))("dispatch", { outcome: "spawned" });
    return file;
}

/** The session id of a raw event, for the audit trail only; undefined when it does not parse. */
function sessionOf(raw) {
    try {
        return JSON.parse(raw).session_id;
    } catch {
        return undefined;
    }
}

/**
 * True when `file` is an event file this hook could have written: directly inside the private
 * scratch directory, with the distill prefix. The worker reads and then deletes the file, so it
 * must never act on any other path.
 */
function isEventFile(file, dir = privateTmpDir()) {
    if (typeof file !== "string" || !file) return false;
    const resolved = path.resolve(file);
    return path.dirname(resolved) === path.resolve(dir) && path.basename(resolved).startsWith(DISTILL_EVENT_PREFIX);
}

/** The detached process reads the event from the file (and deletes it). */
function readEventFile(file, deps = {}) {
    if (!isEventFile(file, deps.tmpDir)) return "";
    const readFile = deps.readFile || ((p) => fs.readFileSync(p, "utf8"));
    const remove = deps.remove || ((p) => fs.rmSync(p, { force: true }));
    try {
        return readFile(file);
    } finally {
        try {
            remove(file);
        } catch {
            // the file is already gone: nothing to do
        }
    }
}

module.exports = {
    ...distillLocal,
    ...distillTranscript,
    ...distillErrors,
    dispatch,
    readEventFile,
    postIngest,
    outcomeOfStatus,
    INGEST,
    run,
    work,
    conversationWorthDistilling,
    otherWork,
    MIN_CONVERSATION_CHARS,
    MIN_STRETCH_CHARS,
};

// Direct execution (Claude Code runs `node hooks/session-distill.js`). The .env fallback is the
// same as session-capture's: hooks do not get the repository's environment.
if (require.main === module) {
    // The worker inherits the credential the hook already resolved: resolving again over the
    // mutated environment could pair a key with a URL from another source.
    if (process.env.KHALA_DISTILL_WORKER !== "1") capture.loadEnvFallback(process.env);
    if (capture.isInsideDistill(process.env)) {
        // Child session of the distiller itself: do nothing (recursion guard).
    } else if (process.env.KHALA_DISTILL_WORKER === "1") {
        // Detached process: does the work, with no Claude Code deadline.
        let input = "";
        try {
            input = readEventFile(process.env.KHALA_DISTILL_EVENT_FILE);
        } catch {
            input = "";
        }
        if (input) work(input);
        else audit.record({ hook: "distill", step: "worker", outcome: "no event" }, process.env);
    } else {
        // Hook: only dispatches and returns, SessionEnd has 1.5 s.
        capture.readStdin(process.stdin).then((raw) => dispatch(raw)).catch(() => undefined);
    }
}
