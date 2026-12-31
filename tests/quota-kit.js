"use strict";

// Shared by the smart quota's suites: a home of its own, a policy, and a Khala that answers from a table.
const fs = require("fs");
const os = require("os");
const path = require("path");
const barState = require("../hooks/bar-state");
const { policyPath } = require("../hooks/quota-policy");
const { ownerOf } = require("../hooks/local-store");

const AUTH = Object.freeze({ url: "https://khala.test", apiKey: "p4f_live_test" });
const PROJECT = "shop";
const NOW = Date.parse("2027-01-04T15:00:00.000Z");
const HEAVY = ["plan", "code", "review"];

/** A policy of the API with these roles changed. */
function policyWith(roles, options = {}) {
    const roleOf = { plan: "planner", code: "builder", review: "checker", search: "light", reading: "light" };
    return {
        contract: "quota/1",
        enabled: true,
        version: 1,
        options,
        activities: Object.entries(roleOf).map(([id, role]) => ({ id, role, weight: HEAVY.includes(id) ? "heavy" : "light" })),
        roles: ["planner", "builder", "checker", "light"].map((id) => ({ id, model: null, capUnit: "usd_cents", taskCap: null, dayCap: null, ...roles[id] })),
    };
}

/** A home with the quota on, and what a suite needs of it. */
function world() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-quota-"));
    const env = { KHALA_CREDENTIALS_FILE: path.join(dir, "credentials"), KHALA_SMART_QUOTA: "1", KHALA_API_KEY: AUTH.apiKey, KHALA_URL: AUTH.url, KHALA_LANG: "en", CLAUDE_CONFIG_DIR: dir };
    return {
        dir,
        env,
        savePolicy(policy, savedAt = NOW) {
            fs.writeFileSync(policyPath(AUTH, PROJECT, env), JSON.stringify({ owner: ownerOf(AUTH), savedAt, policy }));
        },
        /** A session `session-start.js` marked. */
        watch(sessionId) {
            barState.recordProject(sessionId, PROJECT);
            barState.recordQuota(sessionId, true);
        },
        clean: () => fs.rmSync(dir, { recursive: true, force: true }),
    };
}

/** A decision as the API gives it back. */
const answer = (status, body) => ({ ok: status < 400, status, json: async () => body, clone: () => answer(status, body) });

/** An error as the API sends it. */
const refusal = (code) => ({ name: "NotFoundError", cause: { errors: [{ error: code, message: "no" }] }, requestId: "r1" });

/**
 * Khala's queue of decisions, with its rules: one open request per fingerprint, an approval is spent once.
 * `down: true` answers nothing; `canResolve` says whether this person may decide.
 */
function khala({ canResolve = true, costs = [], policy = null } = {}) {
    const server = { requests: [], decisions: [], down: false, canResolve, costs, policy, refuse: 0 };
    server.approve = (id = server.decisions.length) => (server.decisions[id - 1].status = "approved");
    const routes = [
        [/GET .*\/quota\/policy/, () => (server.policy ? answer(200, server.policy) : answer(404, refusal("QUOTA_DISABLED")))],
        [/GET .*\/quota\/costs/, () => answer(200, { data: server.costs })],
        [/POST .*\/quota\/decisions$/, (body) => {
            const open = server.decisions.find((one) => one.requestHash === body.requestHash && one.kind === body.kind && ["pending", "approved"].includes(one.status));
            if (open) return answer(200, { ...open, canResolve: server.canResolve });
            const made = { id: String(server.decisions.length + 1), status: "pending", estimate: null, ...body };
            server.decisions.push(made);
            return answer(201, { ...made, canResolve: server.canResolve });
        }],
        [/POST .*\/resolve$/, (body, one) => {
            if (one.status !== "pending") return answer(409, {});
            one.status = body.decision === "approve" ? "approved" : "denied";
            one.reason = body.reason;
            return answer(200, one);
        }],
        [/POST .*\/consume$/, (body, one) => {
            if (one.status !== "approved" || one.requestHash !== body.requestHash) return answer(409, {});
            one.status = "used";
            return answer(200, { id: one.id, kind: one.kind, status: "used", unit: one.unit, extra: one.extra });
        }],
    ];
    server.fetchImpl = async (url, { method = "GET", body } = {}) => {
        const sent = body ? JSON.parse(body) : undefined;
        server.requests.push({ method, url, body: sent });
        if (server.down) throw new Error("down");
        if (server.refuse) return answer(server.refuse, {});
        const [, reply] = routes.find(([route]) => route.test(`${method} ${url}`));
        const id = /decisions\/([^/]+)\//.exec(url)?.[1];
        return reply(sent, server.decisions[id - 1]);
    };
    return server;
}

module.exports = { AUTH, PROJECT, NOW, policyWith, world, khala, answer, refusal };
