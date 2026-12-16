"use strict";

// Tests for hooks/work-store.js (rule 05, AAA): what is kept of each session's work and which one
// the next session is offered. Real files, in a temporary directory.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { createLocalStore, ownerOf } = require("../hooks/local-store");
const { saveWork, loadSession, offerWork, dropExpired } = require("../hooks/work-store");

const AUTH = Object.freeze({ url: "http://localhost:5001", apiKey: "p4f_live_x" });
const NOW = 1_800_000_000_000;
const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
const OPEN = [{ text: "A", status: "pending" }];
const DONE = [{ text: "A", status: "completed" }];

let baseDir;
let store;

beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-work-"));
    store = { ...createLocalStore({ baseDir }), ownerOf };
});

afterEach(() => {
    fs.rmSync(baseDir, { recursive: true, force: true });
});

const transcriptAged = (ms) => () => ({ mtimeMs: NOW - ms });
const quiet = transcriptAged(10 * MINUTE);
const rec = (over = {}) => ({
    title: "Backlog", titleBy: "ai", prompt: "go", steps: OPEN, recap: "", ask: "", prs: [],
    sessionId: "old", root: "/repo", transcriptPath: "/t/old.jsonl", offset: 10, git: null, background: [], end: "limit", at: NOW - MINUTE, ...over,
});
const save = (record, auth = AUTH) => saveWork(auth, "p", record, { store, now: () => NOW });
const offer = (over = {}, deps = {}, auth = AUTH) => offerWork(auth, "p", { sessionId: "new", root: "/repo", ...over }, { store, now: () => NOW, stat: quiet, ...deps });
const onDisk = () => JSON.parse(fs.readFileSync(path.join(baseDir, "p", "work.json"), "utf8")).owners[ownerOf(AUTH)].sessions;

describe("offerWork — which work", () => {
    it("offers the newest open work of this folder", () => {
        save(rec({ sessionId: "b", at: NOW - 1000 }));
        save(rec({ sessionId: "a", at: NOW - 2000 }));
        expect(offer().sessionId).toBe("b");
    });

    it("an older open work is offered when the newest is finished", () => {
        save(rec({ sessionId: "a", at: NOW - 2000 }));
        save(rec({ sessionId: "b", at: NOW - 1000, end: "ended", steps: DONE }));
        expect(offer().sessionId).toBe("a");
    });

    it.each([
        ["finished work", { end: "ended", steps: DONE }],
        ["work of another folder", { root: "/other" }],
        ["the same session", { sessionId: "new" }],
        ["work older than 7 days", { at: NOW - 8 * DAY }],
    ])("does not offer %s", (_name, over) => {
        save(rec(over));
        expect(offer()).toBeNull();
    });

    it("does not offer a session at work in another window", () => {
        save(rec({ end: null }));
        expect(offer({}, { stat: transcriptAged(30 * 1000) })).toBeNull();
    });

    it.each(["ended", "limit"])("offers it at once when it stopped (%s)", (end) => {
        save(rec({ end }));
        expect(offer({}, { stat: transcriptAged(1000) })).not.toBeNull();
    });

    it("offers a session that was killed and whose transcript is gone", () => {
        save(rec({ end: null, at: NOW - 10 * MINUTE }));
        const stat = () => {
            throw new Error("ENOENT");
        };
        expect(offer({}, { stat })).not.toBeNull();
    });

    it("never shows one Khala account's work to another", () => {
        save(rec());
        expect(offer({}, {}, { ...AUTH, apiKey: "p4f_live_other" })).toBeNull();
    });

    it("has nothing to offer with no file, no project or a corrupt file", () => {
        expect(offer()).toBeNull();
        expect(offerWork(AUTH, null, { sessionId: "new", root: "/repo" }, { store })).toBeNull();
        save(rec());
        fs.writeFileSync(path.join(baseDir, "p", "work.json"), "{half");
        expect(offer()).toBeNull();
    });
});

describe("offerWork — until when", () => {
    it("the offer comes back when the session that got it did no work", () => {
        save(rec());
        offer();
        expect(offer({ sessionId: "third" }).sessionId).toBe("old");
    });

    it("a session that got the offer and failed on the limit keeps it alive", () => {
        save(rec());
        offer();
        save(rec({ sessionId: "new", prompt: "continue", steps: [], at: NOW }));
        expect(offer({ sessionId: "third" }).sessionId).toBe("old");
    });

    it("the offer is gone once that session has steps of its own", () => {
        save(rec());
        offer();
        save(rec({ sessionId: "new", end: "ended", steps: DONE, at: NOW }));
        expect(offer({ sessionId: "third" })).toBeNull();
    });

    it("a session that answered about something else leaves the offer for the next one", () => {
        save(rec());
        offer();
        save(rec({ sessionId: "new", end: "ended", steps: [], recap: "It is 9 pm in Tokyo", at: NOW }));
        expect(offer({ sessionId: "third" }).sessionId).toBe("old");
    });

    it("three sessions that worked with no list of steps end the offer", () => {
        save(rec());
        for (const id of ["s1", "s2", "s3"]) {
            expect(offer({ sessionId: id }).sessionId).toBe("old");
            save(rec({ sessionId: id, end: null, steps: [], at: NOW }));
            save(rec({ sessionId: id, end: "ended", steps: [], at: NOW }));
        }
        expect(offer({ sessionId: "s4" })).toBeNull();
    });

    it("closing the old window late does not bring back work another session took over", () => {
        save(rec());
        offer();
        save(rec({ sessionId: "new", end: "ended", steps: DONE, at: NOW }));
        save(rec({ end: "limit", at: NOW + 1 }));
        expect(offer({ sessionId: "third" })).toBeNull();
    });

    it("work taken over is offered again when its own session went on with it", () => {
        save(rec());
        offer();
        save(rec({ sessionId: "new", end: "ended", steps: DONE, at: NOW }));
        save(rec({ prompt: "one more thing", at: NOW + 1 }));
        expect(offer({ sessionId: "third" }).sessionId).toBe("old");
    });

    it("is not given to a second window while the first that got it is at work", () => {
        save(rec());
        offer();
        save(rec({ sessionId: "new", end: null, steps: [], prompt: "", at: NOW }));
        const busy = { stat: transcriptAged(1000) };
        expect(offer({ sessionId: "third" }, busy)).toBeNull();
    });

    it("of two windows that open together, one gets it", () => {
        save(rec());
        const opened = (sessionId) => save(rec({ sessionId, end: null, steps: [], prompt: "", at: NOW }));
        const noFileYet = { stat: () => { throw new Error("ENOENT"); } };
        opened("b");
        opened("c");
        expect(offer({ sessionId: "b" }, noFileYet).sessionId).toBe("old");
        expect(offer({ sessionId: "c" }, noFileYet)).toBeNull();
    });

    it("every session that got it can take it over, not only the last", () => {
        save(rec());
        offer({ sessionId: "b" });
        offer({ sessionId: "c" });
        save(rec({ sessionId: "b", end: "ended", steps: DONE, at: NOW }));
        expect(offer({ sessionId: "d" })).toBeNull();
    });

    it("work the person cleared is not offered", () => {
        save(rec({ end: "ended", cleared: true }));
        expect(offer()).toBeNull();
    });

    it("another session's work does not take the offer away", () => {
        save(rec());
        offer();
        save(rec({ sessionId: "other", root: "/other", end: null, steps: DONE }));
        expect(offer({ sessionId: "third" }).sessionId).toBe("old");
    });
});

describe("saveWork", () => {
    it("keeps the ten newest sessions", () => {
        for (let i = 11; i >= 0; i--) save(rec({ sessionId: `s${i}`, at: NOW - i }));
        expect(Object.keys(onDisk()).sort()).toEqual(["s0", "s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8", "s9"]);
    });

    it("finished sessions never push an open one out", () => {
        save(rec({ sessionId: "open", at: NOW - MINUTE }));
        for (let i = 0; i < 12; i++) save(rec({ sessionId: `s${i}`, at: NOW - i, end: "ended", steps: DONE }));
        expect(offer().sessionId).toBe("open");
    });

    it("drops what is older than 7 days", () => {
        save(rec({ sessionId: "ancient", at: NOW - 8 * DAY }));
        save(rec());
        expect(Object.keys(onDisk())).toEqual(["old"]);
    });

    it("an event that arrives late does not undo a newer one", () => {
        save(rec({ end: "ended", at: NOW - 1000 }));
        expect(save(rec({ end: null, at: NOW - 2000 }))).toBe(false);
        expect(loadSession(AUTH, "p", "old", { store }).end).toBe("ended");
    });

    it("a limit that arrives after the end of the session still counts", () => {
        save(rec({ end: "ended", recap: "newer", at: NOW - 1000 }));
        save(rec({ end: "limit", recap: "older", at: NOW - 2000 }));
        expect(loadSession(AUTH, "p", "old", { store })).toMatchObject({ end: "limit", recap: "newer", at: NOW - 1000 });
    });

    it("keeps the mark of who got the offer when the old session writes again", () => {
        save(rec());
        offer();
        save(rec({ at: NOW }));
        expect(onDisk().old.offeredTo).toEqual(["new"]);
    });

    it("a session id that looks like a property of the object is just a name", () => {
        save(rec({ sessionId: "__proto__" }));
        expect(loadSession(AUTH, "p", "__proto__", { store }).prompt).toBe("go");
        expect(loadSession(AUTH, "p", "constructor", { store })).toBeNull();
        expect({}.prompt).toBeUndefined();
    });

    it("the session being saved always stays, even with ten others open", () => {
        for (let i = 0; i < 10; i++) save(rec({ sessionId: `s${i}`, at: NOW - i }));
        save(rec({ sessionId: "current", end: null, steps: DONE, at: NOW }));
        expect(loadSession(AUTH, "p", "current", { store })).not.toBeNull();
    });

    it.each([
        ["a step that is not one", { steps: [null] }],
        ["no pull requests", { prs: undefined }],
        ["no background", { background: undefined }],
        ["no time", { at: "yesterday" }],
    ])("a kept session with %s is dropped, and the others go on", (_name, over) => {
        save(rec());
        store.updateWork("p", (entry) => ({ sessions: { ...entry.sessions, broken: { ...rec({ sessionId: "broken", end: "ended", at: NOW }), ...over } } }), { owner: ownerOf(AUTH) });
        expect(save(rec({ sessionId: "next", root: "/other" }))).toBe(true);
        expect(offer().sessionId).toBe("old");
    });

    it("does nothing without a project", () => {
        expect(saveWork(AUTH, null, rec(), { store })).toBe(false);
    });
});

describe("dropExpired", () => {
    const OTHER = { ...AUTH, apiKey: "p4f_live_old_key" };
    const file = (project) => path.join(baseDir, project, "work.json");
    const aged = (auth, project, days, sessionId = "old") => saveWork(auth, project, rec({ sessionId, at: NOW - days * DAY }), { store, now: () => NOW - days * DAY });

    it("deletes what is older than 7 days, of every account and project", () => {
        aged(OTHER, "p", 30);
        aged(AUTH, "p", 1);
        aged(AUTH, "closed-project", 30);
        dropExpired({ store, now: () => NOW });
        expect(store.loadWork("p", { owner: ownerOf(OTHER) })).toBeNull();
        expect(store.loadWork("p", { owner: ownerOf(AUTH) }).sessions.old).toBeDefined();
        expect(fs.existsSync(file("closed-project"))).toBe(false);
    });

    it("writes nothing when nothing expired", () => {
        aged(AUTH, "p", 1);
        const before = fs.statSync(file("p")).ino;
        dropExpired({ store, now: () => NOW });
        expect(fs.statSync(file("p")).ino).toBe(before);
    });

    it("a corrupt file, or no folder, stops nothing", () => {
        aged(AUTH, "bad", 1);
        fs.writeFileSync(file("bad"), "{half");
        aged(AUTH, "z", 30);
        expect(() => dropExpired({ store, now: () => NOW })).not.toThrow();
        expect(fs.existsSync(file("z"))).toBe(false);
        expect(() => dropExpired({ store: createLocalStore({ baseDir: path.join(baseDir, "none") }), now: () => NOW })).not.toThrow();
    });
});
