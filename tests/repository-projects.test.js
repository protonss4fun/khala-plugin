"use strict";

// Two repositories of the same name are two projects (rule 05, AAA): what leaves the machine is the
// Git address without credential, the answer is kept per account, and a hook that cannot wait reads it.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { git, tempDir, createRepository } = require("./git-kit");
const projects = require("../hooks/repository-projects");
const projectId = require("../hooks/project-id");
const capture = require("../hooks/session-capture");
const agentCapture = require("../hooks/agent-capture");
const sessionStart = require("../hooks/session-start");
const khalaDoc = require("../scripts/khala-doc");

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const NOW = Date.parse("2026-12-15T12:00:00Z");
const CORE = "github.com/acme/core";
const OTHER_CORE = "github.com/beta/core";

let dir;
let env;
beforeEach(() => {
    dir = tempDir("khala-repository-projects-");
    env = { KHALA_API_KEY: "key-one", KHALA_URL: "http://localhost:5001/", KHALA_CREDENTIALS_FILE: path.join(dir, "home", "credentials") };
    projectId.clearProjectIdCache();
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const authOf = (from = env) => ({ url: from.KHALA_URL, apiKey: from.KHALA_API_KEY });
const copyFile = (from = env) => projects.copyPath(authOf(from), from);

/** An API that answers with these projects. */
function api(answers = { [CORE]: "core", [OTHER_CORE]: "core@beta" }) {
    return jest.fn(async (_url, { body }) => {
        const { repositories } = JSON.parse(body);
        return { ok: true, status: 200, json: async () => ({ data: repositories.map((repository) => ({ repository, projectId: answers[repository] })) }) };
    });
}
const asked = (fetchImpl) => fetchImpl.mock.calls.map(([, { body }]) => JSON.parse(body).repositories);
const lookup = (address, { now = NOW, from = env } = {}) => {
    const saved = projects.savedProjects(from, now);
    return saved ? saved(address) : null;
};

describe("the address of a repository", () => {
    it.each([
        ["git@github.com:acme/core.git", CORE],
        ["https://github.com/acme/core", CORE],
        ["https://GitHub.com/acme/core.git/", CORE],
        ["ssh://git@gitlab.example.test:2222/acme/front/core.git", "gitlab.example.test/acme/front/core"],
        ["work-alias:acme/core.git", "work-alias/acme/core"],
        ["https://gitserver/acme/core.git", "gitserver/acme/core"],
        ["https://dev.azure.com/acme/shop/_git/core", "dev.azure.com/acme/shop/_git/core"],
        ["https://dev.azure.com/acme/My%20Shop/_git/core", "dev.azure.com/acme/My%20Shop/_git/core"],
    ])("%s is %s", (url, expected) => {
        expect(projects.addressFromRemoteUrl(url)).toBe(expected);
    });

    it.each([
        "https://ada:s3cret-value@github.com/acme/core.git",
        "https://s3cret-value@github.com/acme/core.git?token=s3cret-value#s3cret-value",
        "https://oauth2:s3cret-value@github.com:8443/acme/core",
        "s3cret-value@github.com:acme/core.git?token=s3cret-value",
    ])("never carries the credential, the port or the query", (url) => {
        expect(projects.addressFromRemoteUrl(url)).toBe(CORE);
    });

    it.each(["/srv/git/core.git", "../core", "./a:b/core", "file:///Users/ada/core.git", "C:\\Users\\ada\\core", "C:/Users/ada/core", "~/core", "git@host.test:/srv/acme/core.git", "host.test:~/core.git", "ssh://git@host.test/~ada/core.git", "ssh://nas/home/ada/core.git", "localhost:acme/core.git", "http://localhost:3000/acme/core", "ssh://git@10.0.0.5/home/ada/core.git", "ssh://git@[::1]/acme/core.git", "host.test:../ada/core", "", null, "https://", "git@github.com:acme/my core", `git@github.com:acme/${"x".repeat(300)}`])(
        "%s has no address: a path of the machine is never told",
        (url) => {
            expect(projects.addressFromRemoteUrl(url)).toBe("");
        }
    );

    it("a fork is the repository it came from; an upstream of another name is not", () => {
        expect(projects.addressOf("git@github.com:ada/core.git", () => "git@github.com:acme/Core.git")).toBe("github.com/acme/Core");
        expect(projects.addressOf("git@github.com:acme/core.git", () => "git@github.com:acme/template.git")).toBe(CORE);
        expect(projects.addressOf("git@github.com:acme/core.git", () => null)).toBe(CORE);
    });

    it("does not read the upstream of a repository with no address", () => {
        const readUpstream = jest.fn();
        expect(projects.addressOf("/srv/git/core.git", readUpstream)).toBe("");
        expect(readUpstream).not.toHaveBeenCalled();
    });
});

describe("the copy on the machine", () => {
    it("the second call within the day makes no request", async () => {
        // Arrange
        const fetchImpl = api();

        // Act
        await projects.askProjects([CORE, OTHER_CORE, CORE], env, { fetchImpl, now: NOW });
        await projects.askProjects([CORE, OTHER_CORE], env, { fetchImpl, now: NOW + DAY_MS - 1 });

        // Assert
        expect(asked(fetchImpl)).toEqual([[CORE, OTHER_CORE]]);
        expect(fetchImpl.mock.calls[0][0]).toBe("http://localhost:5001/projects/resolve");
        expect(lookup(CORE)).toBe("core");
        expect(lookup(OTHER_CORE)).toBe("core@beta");
    });

    it("asks only for what is new, and again after a day", async () => {
        const fetchImpl = api();
        await projects.askProjects([CORE], env, { fetchImpl, now: NOW });
        await projects.askProjects([CORE, OTHER_CORE], env, { fetchImpl, now: NOW + HOUR_MS });
        await projects.askProjects([CORE, OTHER_CORE], env, { fetchImpl, now: NOW + DAY_MS });
        expect(asked(fetchImpl)).toEqual([[CORE], [OTHER_CORE], [CORE]]);
    });

    it("is private, and holds neither the key nor the URL", async () => {
        await projects.askProjects([CORE], env, { fetchImpl: api(), now: NOW });
        const text = fs.readFileSync(copyFile(), "utf8");
        expect(fs.statSync(copyFile()).mode & 0o777).toBe(0o600);
        expect(text).not.toMatch(/key-one|localhost/);
        expect(fs.readdirSync(path.dirname(copyFile()))).toEqual([path.basename(copyFile())]);
    });

    it("belongs to the account that asked", async () => {
        const other = { ...env, KHALA_API_KEY: "key-two" };
        await projects.askProjects([CORE], env, { fetchImpl: api({ [CORE]: "core@acme" }), now: NOW });
        expect(lookup(CORE, { from: other })).toBeNull();
        // Even when the file is put in the place of the other account's.
        fs.copyFileSync(copyFile(), copyFile(other));
        expect(lookup(CORE, { from: other })).toBeNull();
    });

    it.each([["corrupted", "{"], ["a list", "[]"], ["null", "null"], ["with no projects", '{"owner":"x"}']])("counts as empty when it is %s", async (_name, text) => {
        fs.mkdirSync(path.dirname(copyFile()), { recursive: true });
        fs.writeFileSync(copyFile(), text);
        expect(lookup(CORE)).toBeNull();
        await projects.askProjects([CORE], env, { fetchImpl: api(), now: NOW });
        expect(lookup(CORE)).toBe("core");
    });

    it("with the API down the old answer holds for 30 days, then the repository's name does", async () => {
        const down = jest.fn(async () => {
            throw new Error("offline");
        });
        await projects.askProjects([OTHER_CORE], env, { fetchImpl: api(), now: NOW });
        await projects.askProjects([OTHER_CORE], env, { fetchImpl: down, now: NOW + 2 * DAY_MS });
        expect(down).toHaveBeenCalledTimes(1);
        expect(lookup(OTHER_CORE, { now: NOW + 30 * DAY_MS - 1 })).toBe("core@beta");
        expect(lookup(OTHER_CORE, { now: NOW + 30 * DAY_MS })).toBe("");
    });

    it.each([
        ["an API that does not know the route", async () => ({ ok: false, status: 404 })],
        ["an API that is down", async () => Promise.reject(new Error("offline"))],
        ["a body of another shape", async () => ({ ok: true, json: async () => ({ observations: [] }) })],
    ])("%s is not asked again for 5 minutes", async (_name, answer) => {
        const fetchImpl = jest.fn(answer);
        await projects.askProjects([CORE], env, { fetchImpl, now: NOW });
        await projects.askProjects([CORE], env, { fetchImpl, now: NOW + projects.RETRY_MS - 1 });
        expect(fetchImpl).toHaveBeenCalledTimes(1);
        await projects.askProjects([CORE], env, { fetchImpl: api(), now: NOW + projects.RETRY_MS });
        expect(lookup(CORE, { now: NOW + projects.RETRY_MS })).toBe("core");
    });

    it("in the background, a repository with no answer is asked about even right after a failure", async () => {
        const down = jest.fn(async () => ({ ok: false, status: 429 }));
        await projects.askProjects([CORE], env, { fetchImpl: down, now: NOW });
        await projects.askProjects([CORE], env, { fetchImpl: api(), now: NOW + 1, patient: true });
        expect(lookup(CORE, { now: NOW + 1 })).toBe("core");

        // An answer still in use is not worth insisting on.
        await projects.askProjects([CORE], env, { fetchImpl: down, now: NOW + 2 * DAY_MS, patient: true });
        await projects.askProjects([CORE], env, { fetchImpl: down, now: NOW + 2 * DAY_MS + 1, patient: true });
        expect(down).toHaveBeenCalledTimes(2);
    });

    it("an entry that is no answer is ignored, and the copy is written again", async () => {
        await projects.askProjects([CORE], env, { fetchImpl: api(), now: NOW });
        const file = projects.copyPath({ apiKey: env.KHALA_API_KEY, url: env.KHALA_URL }, env);
        const saved = JSON.parse(fs.readFileSync(file, "utf8"));
        fs.writeFileSync(file, JSON.stringify({ ...saved, projects: { ...saved.projects, broken: null } }));
        await projects.askProjects([OTHER_CORE], env, { fetchImpl: api(), now: NOW });
        expect(lookup(OTHER_CORE)).toBe("core@beta");
        expect(lookup(CORE)).toBe("core");
    });

    it.each(["", "..", "a\nb", "x".repeat(65), 7, null])("an answer that is no project name (%j) is dropped", async (answer) => {
        await projects.askProjects([CORE], env, { fetchImpl: api({ [CORE]: answer }), now: NOW });
        expect(lookup(CORE)).toBeNull();
    });

    it("an answer about a repository nobody asked for is dropped", async () => {
        const fetchImpl = jest.fn(async () => ({ ok: true, json: async () => ({ data: [{ repository: OTHER_CORE, projectId: "x" }, { repository: CORE, projectId: "core" }] }) }));
        await projects.askProjects([CORE], env, { fetchImpl, now: NOW });
        expect(lookup(OTHER_CORE)).toBe("");
        expect(lookup(CORE)).toBe("core");
    });

    it("asks for at most 20 at a time, the first ones", async () => {
        const many = Array.from({ length: 25 }, (_, i) => `github.com/acme/r${i}`);
        const fetchImpl = api(Object.fromEntries(many.map((address) => [address, address.split("/").pop()])));
        await projects.askProjects(many, env, { fetchImpl, now: NOW });
        expect(asked(fetchImpl)).toEqual([many.slice(0, 20)]);
    });

    it("without a credential, or an address, nothing is asked", async () => {
        const fetchImpl = api();
        await projects.askProjects([CORE], { ...env, KHALA_API_KEY: "" }, { fetchImpl });
        await projects.askProjects(["", ""], env, { fetchImpl });
        expect(fetchImpl).not.toHaveBeenCalled();
        expect(projects.savedProjects({})).toBeNull();
    });

    it("a home that cannot be written only means asking again", async () => {
        fs.writeFileSync(path.join(dir, "home"), "a file, not a folder");
        await expect(projects.askProjects([CORE], env, { fetchImpl: api(), now: NOW })).resolves.toBeUndefined();
        expect(lookup(CORE)).toBeNull();
    });
});

describe("the project of a folder", () => {
    /** A clone in `<dir>/<owner>/core`. */
    function clone(owner, remote = `git@github.com:${owner}/core.git`) {
        fs.mkdirSync(path.join(dir, owner), { recursive: true });
        const repo = createRepository(path.join(dir, owner), "core");
        git(repo, "remote", "add", "origin", remote);
        return repo;
    }

    it("two repositories of the same name are two projects, known by the hooks that cannot wait", async () => {
        // Arrange
        const acme = clone("acme");
        const beta = clone("beta", "https://ada:s3cret-value@github.com/beta/core.git");
        const fetchImpl = api();
        // Asked before: the name this process remembers must not win over the answer.
        expect(projectId.projectIdForPath(beta, { env })).toBe("core");

        // Act
        await projectId.learnProjects({ home: acme, others: [beta, dir] }, env, { fetchImpl });

        // Assert
        expect(asked(fetchImpl)).toEqual([[CORE, OTHER_CORE]]);
        expect(JSON.stringify(fetchImpl.mock.calls)).not.toContain("s3cret-value");
        expect(projectId.projectIdForPath(acme, { env })).toBe("core");
        expect(projectId.projectIdForPath(beta, { env })).toBe("core@beta");
        projectId.clearProjectIdCache();
        expect(projectId.projectIdForPath(beta, { env })).toBe("core@beta");
    });

    it("a fork is the original's project", async () => {
        const fork = clone("ada");
        git(fork, "remote", "add", "upstream", "https://github.com/beta/core.git");
        await projectId.learnProjects({ home: fork }, env, { fetchImpl: api() });
        expect(projectId.projectIdForPath(fork, { env })).toBe("core@beta");
    });

    it("KHALA_PROJECT names the session's own, which is not told to the API; the others are", async () => {
        const fetchImpl = api();
        const named = { ...env, KHALA_PROJECT: "shop" };
        await projectId.learnProjects({ home: clone("acme"), others: [clone("beta")] }, named, { fetchImpl });
        expect(asked(fetchImpl)).toEqual([[OTHER_CORE]]);
        expect(projectId.projectIdForPath(dir, { env: named })).toBe("shop");
    });

    it("with no answer, the repository's name is the project, as before", async () => {
        const repo = clone("beta");
        await projectId.learnProjects({ home: repo }, env, { fetchImpl: async () => ({ ok: false, status: 404 }) });
        expect(projectId.projectIdForPath(repo, { env })).toBe("core");
    });

    it("without a credential no git runs", async () => {
        const exec = jest.fn();
        await projectId.learnProjects({ home: dir }, {}, { exec });
        expect(exec).not.toHaveBeenCalled();
    });

    it("the server fallback of a session sends it to the project the API gave", async () => {
        // Arrange
        const repo = clone("beta");
        const transcript = JSON.stringify({ type: "user", message: { role: "user", content: "fix the refund" } });
        const sent = [];
        const originalFetch = global.fetch;
        const resolve = api();
        global.fetch = jest.fn(async (url, options) => {
            if (url.endsWith("/projects/resolve")) return resolve(url, options);
            sent.push(JSON.parse(options.body).projectId);
            return { ok: true, status: 200, json: async () => ({}) };
        });

        // Act
        try {
            await capture.run(env, { input: JSON.stringify({ session_id: "s", transcript_path: "/t", cwd: repo }), readFile: () => transcript, audit: jest.fn() });
        } finally {
            global.fetch = originalFetch;
        }

        // Assert
        expect(sent).toEqual(["core@beta"]);
    });
});

describe("the hooks that may wait learn it before they send anything", () => {
    let repo;
    let posted;
    const originalFetch = global.fetch;
    beforeEach(() => {
        fs.mkdirSync(path.join(dir, "beta"));
        repo = createRepository(path.join(dir, "beta"), "core");
        git(repo, "remote", "add", "origin", "git@github.com:beta/core.git");
        posted = [];
        const resolve = api();
        global.fetch = jest.fn(async (url, options = {}) => {
            if (url.endsWith("/projects/resolve")) return resolve(url, options);
            posted.push(new URL(url).searchParams.get("projectId"));
            return { ok: false, status: 503 };
        });
    });
    afterEach(() => {
        global.fetch = originalFetch;
    });

    it("the session start asks for the digest of the project the API gave", async () => {
        const recordProject = jest.fn();
        await sessionStart.run({ ...env, KHALA_MEMORY_CONTROL: "0" }, { write: jest.fn() }, {
            input: JSON.stringify({ session_id: "s", cwd: repo }),
            barState: { prune: jest.fn(), recordProject, recordAccess: jest.fn() },
            contextStore: { saveSessionContext: jest.fn() },
            privateTmp: { pruneOld: jest.fn() },
            buildProjectMap: () => "",
        });
        expect(posted).toContain("core@beta");
        expect(posted).not.toContain("core");
        expect(recordProject.mock.calls[0]).toContain("core@beta");
    });

    it("the other agents capture and report to it", async () => {
        // Arrange
        const transcript = path.join(dir, "t.jsonl");
        fs.writeFileSync(transcript, `${"x".repeat(20000)}\n`);
        const event = { hook_event_name: "SessionEnd", session_id: "s", transcript_path: transcript, cwd: repo };
        const postInference = jest.fn(async () => true);

        // Act
        await agentCapture.run(event, { name: "fake", transcriptText: (raw) => raw }, env, { tmpDir: dir, seenOpts: { dir }, audit: jest.fn(), lockWaitMs: 0, postInference });

        // Assert
        expect(postInference.mock.calls[0][0].projectId).toBe("core@beta");
    });

    it("/khala:doc reads the concepts of it, and --project still wins", async () => {
        const file = path.join(dir, "guide.md");
        fs.writeFileSync(file, "# Guide\n");
        const urls = [];
        const resolve = api();
        const fetchImpl = async (url, options) => {
            if (url.endsWith("/projects/resolve")) return resolve(url, options);
            urls.push(decodeURIComponent(new URL(url).pathname));
            const body = url.endsWith("/documents/reading-prompt") ? { version: 1, instructions: "Read the document. ".repeat(5) } : { data: [] };
            return { ok: true, status: 200, json: async () => body };
        };
        const out = { write: jest.fn() };
        await khalaDoc.run(["context", file], env, out, out, { fetchImpl, cwd: repo, now: () => NOW });
        expect(resolve).toHaveBeenCalledTimes(1);
        await khalaDoc.run(["context", file, "--project", "shop"], env, out, out, { fetchImpl, cwd: repo, now: () => NOW });
        expect(resolve).toHaveBeenCalledTimes(1);
        expect(urls.join(" ")).toContain("core@beta");
        expect(urls.join(" ")).toContain("shop");
    });
});

it("the suite never writes in the home of whoever runs it", () => {
    expect(projects.copyPath(authOf(), {}).startsWith(os.tmpdir()) || projects.copyPath(authOf(), {}).startsWith(fs.realpathSync(os.tmpdir()))).toBe(true);
});
