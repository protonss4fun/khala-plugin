"use strict";

// WHAT KIND OF WORK EACH REQUEST WAS — for the usage split by role (`roles` in the usage report).
//
// With the smart quota on (`smartQuota`, off by default), the report also says how much of the
// session went to planning, building, checking and light work. The activity comes from what the
// transcript shows, in this order:
//   1. a request of a subagent: the subagent's type (`Explore` searches, `Plan` plans, a type whose
//      name ends in "reviewer" reviews);
//   2. a request of the main conversation: the tools of its turn. A turn that changed code is code;
//      one that only read or searched is light. A plan handed in closes a stretch of its own: what came
//      before it is planning, and what follows is told by its own tools;
//   3. anything else is sent without a role. A shell command can be any work, so it says nothing.
// It is never guessed: the console shows the part without a role next to the others.
// The day is São Paulo's (quota-day.js), so the server's total of the day is the one the cap uses.
//
// Only the role, the activity, day, model and counts leave this module (with the account's code, and
// the branch when the org asks for the cost by branch): no tool input, file name or subagent type.
//
// Native modules only (hooks/ has no node_modules).

const fs = require("fs");
const path = require("path");
const { quotaDayOf } = require("./quota-day");
const { METERS, MODEL_PATTERN, MAX_LINE_CHARS, SUBAGENT_DIR, bucketsOf, branchOf, dayInWindow, weightOf } = require("./usage-transcript");

// What the server takes in one report.
const MAX_ENTRIES = 100;
const MAX_ROWS = 400;
const MAX_ENTRY_ROWS = 200;

const ROLE_OF = Object.freeze({ plan: "planner", code: "builder", review: "checker", search: "light", reading: "light" });
const ACTIVITY_OF_AGENT = Object.freeze({ Explore: "search", Plan: "plan", "claude-code-guide": "search", "web-fetch": "reading" });
const REVIEWER = /(^|[-_:])(code-)?reviewer$/i;
const EDIT_TOOLS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);
const SEARCH_TOOLS = new Set(["Grep", "Glob", "LS", "WebSearch"]);
const READ_TOOLS = new Set(["Read", "NotebookRead", "WebFetch"]);
const PLAN_TOOL = "ExitPlanMode";
// The agent's own bookkeeping: it says nothing about the work.
const NEUTRAL_TOOLS = /^(TodoWrite|TodoRead|TaskCreate|TaskUpdate|TaskList|TaskGet|ToolSearch|mcp__.*__(update_plan|wrap_up))$/;
// Writing a document is not writing code, and may be anything from a plan to a report.
const DOCUMENT = /\.(md|mdx|markdown|txt|rst|adoc)$/i;
const AGENT_ID = /^[A-Za-z0-9_-]{1,128}$/;
// The API error that says the quota ran out, and the texts of a passing refusal that comes under the
// same name: the person's quota is fine then.
const QUOTA_ERROR = "rate_limit";
const PASSING_REFUSAL = /temporarily limiting requests|request rejected \(429\)/i;

/** The activity of a subagent by its type, or "". */
function activityOfAgent(type) {
    if (typeof type !== "string") return "";
    if (Object.hasOwn(ACTIVITY_OF_AGENT, type)) return ACTIVITY_OF_AGENT[type];
    return REVIEWER.test(type) ? "review" : "";
}

/** What one tool call shows: "code", "plan", "search", "reading", "" (nothing) or "other". */
function signOf({ name, input }) {
    if (EDIT_TOOLS.has(name)) return DOCUMENT.test(String((input && (input.file_path || input.notebook_path)) || "")) ? "other" : "code";
    if (name === PLAN_TOOL) return "plan";
    if (SEARCH_TOOLS.has(name)) return "search";
    if (READ_TOOLS.has(name)) return "reading";
    return NEUTRAL_TOOLS.test(String(name)) ? "" : "other";
}

/** The activity of a turn by the signs of its tools, or "". */
function activityOfTurn(signs) {
    for (const strong of ["code", "plan"]) if (signs.has(strong)) return strong;
    if (signs.has("other")) return "";
    return ["reading", "search"].find((sign) => signs.has(sign)) || "";
}

/** The type of a subagent, from the file Claude Code keeps next to its transcript; "" when absent. */
function agentTypeReader(transcriptPath, fsImpl = fs) {
    const dir = path.join(path.dirname(transcriptPath), path.basename(transcriptPath, ".jsonl"), SUBAGENT_DIR);
    const known = new Map();
    return (agentId) => {
        if (!AGENT_ID.test(agentId)) return "";
        if (!known.has(agentId)) {
            let type = "";
            try {
                type = JSON.parse(fsImpl.readFileSync(path.join(dir, `agent-${agentId}.meta.json`), "utf8")).agentType;
            } catch {
                // an older Claude Code keeps no such file
            }
            known.set(agentId, type);
        }
        return known.get(agentId);
    };
}

/** Is it something other than tool results: the text that opens a turn? */
const hasText = (content) => typeof content === "string" || (Array.isArray(content) && content.some((block) => block && block.type !== "tool_result"));

const toolCalls = (content) => (Array.isArray(content) ? content.filter((block) => block && block.type === "tool_use") : []);
const isRealModel = (model) => typeof model === "string" && MODEL_PATTERN.test(model);
const isQuotaStop = ({ error, message }) => error === QUOTA_ERROR && !PASSING_REFUSAL.test(JSON.stringify(message.content || ""));

/** Where an answer was given: the subagent or the turn, the moment and the branch. */
function placeOf(entry, turn) {
    const isAgent = Boolean(entry.isSidechain);
    const agentId = isAgent && typeof entry.agentId === "string" ? entry.agentId : "";
    return { agentId, isAgent, turn, at: Date.parse(entry.timestamp), branch: branchOf(entry) };
}

/** The day of São Paulo an answer counts in, for the cap of the day; `utcDay` when its moment is not known. */
const dayAt = (place, utcDay) => (place && Number.isFinite(place.at) ? quotaDayOf(place.at) : utcDay);

/** The entry of a line that opens a turn or answers in one; null for any other, unparsed when the text already tells. */
function entryOf(line, sessionId) {
    if (!line || line.length > MAX_LINE_CHARS) return null;
    const isPrompt = line.includes('"type":"user"') && !line.includes('"tool_result"');
    if (!isPrompt && !line.includes('"type":"assistant"')) return null;
    try {
        const entry = JSON.parse(line);
        return entry && entry.sessionId === sessionId && entry.message ? entry : null;
    } catch {
        return null;
    }
}

/**
 * Notes, line by line, where each request was made: the subagent or the turn, and when.
 * @param {string} sessionId - only lines of this session count
 * @param {{ typeOf: (agentId: string) => string, accountAt?: (ms: number) => string, now?: number }} opts
 */
function createRoleCollector(sessionId, { typeOf, accountAt = () => "", now = Date.now() }) {
    const places = new Map();
    const stops = new Map();
    const lastModel = new Map();
    let turn = { signs: new Set() };
    let promptId = null;

    function openTurn(entry) {
        if (entry.isSidechain || !hasText(entry.message.content)) return;
        // A skill's text or the summary of a compaction comes inside the turn, under its prompt's id.
        const isNew = entry.promptId ? entry.promptId !== promptId : !entry.isMeta && !entry.isCompactSummary;
        if (!isNew) return;
        promptId = entry.promptId || null;
        turn = { signs: new Set() };
    }

    function addAnswer(entry) {
        const { id, model, content } = entry.message;
        const place = placeOf(entry, turn);
        if (entry.isApiErrorMessage) {
            addStop(entry, place);
            return;
        }
        if (!places.has(id)) places.set(id, place);
        if (isRealModel(model)) lastModel.set(place.agentId, model.toLowerCase());
        if (place.isAgent) return;
        const signs = toolCalls(content).map(signOf);
        for (const sign of signs) places.get(id).turn.signs.add(sign);
        // The approved plan is carried out under the same prompt.
        if (signs.includes("plan")) turn = { signs: new Set() };
    }

    /** The quota ran out: counted on the model the conversation was using. */
    function addStop(entry, place) {
        const model = lastModel.get(place.agentId);
        if (!model || !isQuotaStop(entry)) return;
        stops.set(entry.uuid || entry.message.id, { ...place, model, date: dayAt(place, String(entry.timestamp).slice(0, 10)) });
    }

    /** The role, activity, account and (when asked) branch of a place; what is not known is left out. */
    function splitOf(place, byBranch) {
        const activity = !place ? "" : place.isAgent ? activityOfAgent(typeOf(place.agentId)) : activityOfTurn(place.turn.signs);
        const account = place ? accountAt(place.at) : "";
        const branch = byBranch && place ? place.branch : "";
        return { ...(activity ? { role: ROLE_OF[activity], activity } : {}), ...(account ? { account } : {}), ...(branch ? { branch } : {}) };
    }

    return {
        add(line) {
            const entry = entryOf(line, sessionId);
            if (!entry) return;
            if (entry.type === "user") openTurn(entry);
            else if (entry.type === "assistant") addAnswer(entry);
        },
        /**
         * The session's requests, the same the totals count, split by role, activity and account.
         * @param {Array<{ id: string, date: string, model: string, meters: object }>} requests
         * @param {{ byBranch?: boolean }} [opts]
         * @returns {(Array<{ role?: string, activity?: string, account?: string, branch?: string, buckets: Array<object> }>|null)}
         */
        roles(requests, { byBranch = false } = {}) {
            const groups = new Map();
            const groupOf = (place) => {
                const split = splitOf(place, byBranch);
                const key = JSON.stringify([split.activity, split.account, split.branch]);
                if (!groups.has(key)) groups.set(key, { split, requests: [], stops: [] });
                return groups.get(key);
            };
            for (const request of requests) {
                // Asked with the UTC day, as the totals do: a clock behind would leave here a request they do not have.
                if (!dayInWindow(request.date, now)) continue;
                const place = places.get(request.id);
                groupOf(place).requests.push({ ...request, date: dayAt(place, request.date) });
            }
            for (const stop of stops.values()) if (dayInWindow(stop.date, now)) groupOf(stop).stops.push(stop);
            const entries = [...groups.values()]
                .map(({ split, requests: list, stops: halted }) => ({ ...split, buckets: withStops(bucketsOf(list, now), halted) }))
                .filter((entry) => entry.buckets.length > 0)
                .sort((a, b) => weightOf(b) - weightOf(a));
            return entries.length ? fitting(entries) : null;
        },
    };
}

const emptyBucket = ({ date, model }) => ({ date, model, ...Object.fromEntries(METERS.map((meter) => [meter, 0])), requests: 0 });

/** Adds rows into a list of buckets, one per day and model. */
function addRows(buckets, rows) {
    const byKey = new Map(buckets.map((bucket) => [`${bucket.date} ${bucket.model}`, { ...bucket }]));
    for (const row of rows) {
        const key = `${row.date} ${row.model}`;
        const total = byKey.get(key) || emptyBucket(row);
        for (const name of [...METERS, "requests"]) total[name] += row[name];
        if (row.quotaStops) total.quotaStops = (total.quotaStops || 0) + row.quotaStops;
        byKey.set(key, total);
    }
    return [...byKey.values()];
}

/** The buckets with the times the quota stopped the work; a stop can come on a day without a request. */
const withStops = (buckets, stops) => addRows(buckets, stops.map((stop) => ({ ...emptyBucket(stop), quotaStops: 1 })));

/**
 * At most what the server takes: the lightest entries are added up in the one without a role, so the
 * split still has every request. `null` when not even that fits.
 */
function fitting(entries) {
    const rowsOf = (list) => list.reduce((sum, entry) => sum + entry.buckets.length, 0);
    if (entries.length <= MAX_ENTRIES && rowsOf(entries) <= MAX_ROWS && entries.every((entry) => entry.buckets.length <= MAX_ENTRY_ROWS)) return entries;
    const dayModels = addRows([], entries.flatMap((entry) => entry.buckets)).length;
    if (dayModels > MAX_ENTRY_ROWS) return null;
    const kept = [];
    let rest = [];
    let rows = dayModels; // the room the entry without a role may need
    for (const entry of entries) {
        const isBare = Object.keys(entry).length === 1;
        if (isBare || kept.length >= MAX_ENTRIES - 1 || rows + entry.buckets.length > MAX_ROWS) {
            rest = addRows(rest, entry.buckets);
        } else {
            kept.push(entry);
            rows += entry.buckets.length;
        }
    }
    return [...kept, { buckets: rest }];
}

module.exports = { createRoleCollector, agentTypeReader, activityOfAgent, activityOfTurn, signOf, ROLE_OF, MAX_ENTRIES, MAX_ROWS };
