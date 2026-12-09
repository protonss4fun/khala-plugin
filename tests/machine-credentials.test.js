"use strict";

// Tests of the machine credential (rule 05, AAA). The promise: one login covers every project on
// the machine, in a file only its owner can read, and the key never goes into an error message.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { Readable } = require("stream");
const creds = require("../hooks/machine-credentials");

let dir;
let file;

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "khala-creds-test-"));
    file = path.join(dir, "nested", "credentials");
});

afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
});

function sink() {
    let text = "";
    return { write: (chunk) => (text += chunk), text: () => text };
}

describe("machine-credentials — location", () => {
    it("uses ~/.khala/credentials by default", () => {
        // Act
        const where = creds.credentialsPath({});

        // Assert
        expect(where).toBe(path.join(os.homedir(), ".khala", "credentials"));
    });

    it("KHALA_CREDENTIALS_FILE overrides the path", () => {
        // Act
        const where = creds.credentialsPath({ KHALA_CREDENTIALS_FILE: "/tmp/x" });

        // Assert
        expect(where).toBe("/tmp/x");
    });

    it("credentialsPathFor: the environment's own file wins", () => {
        // Act
        const where = creds.credentialsPathFor({ KHALA_CREDENTIALS_FILE: "/own/credentials" });

        // Assert
        expect(where).toBe("/own/credentials");
    });

    it.each([
        ["a partial environment", {}],
        ["an empty value", { KHALA_CREDENTIALS_FILE: "" }],
        ["an explicit undefined", { KHALA_CREDENTIALS_FILE: undefined }],
    ])("credentialsPathFor: %s falls back to the process's file, never to the home", (_label, env) => {
        // Act
        const where = creds.credentialsPathFor(env);

        // Assert
        expect(where).toBe(process.env.KHALA_CREDENTIALS_FILE);
    });
});

describe("machine-credentials — writing", () => {
    it("creates the file with the key and url, readable only by its owner, in a private directory", () => {
        // Act
        const saved = creds.writeCredentials({ apiKey: "p4f_live_abc", url: "http://localhost:5001" }, { file });

        // Assert
        expect(saved).toBe(file);
        expect(fs.readFileSync(file, "utf8")).toBe("KHALA_API_KEY=p4f_live_abc\nKHALA_URL=http://localhost:5001\n");
        expect(fs.statSync(file).mode & 0o777).toBe(0o600);
        expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
        expect(fs.readdirSync(path.dirname(file))).toEqual(["credentials"]); // no leftover .tmp
    });

    it("retries a rename Windows refuses for a moment (file held by an antivirus) and writes the key", () => {
        // Arrange
        const busy = (code) => Object.assign(new Error(`${code}: operation not permitted, rename`), { code });
        const renameSync = jest
            .fn()
            .mockImplementationOnce(() => {
                throw busy("EPERM");
            })
            .mockImplementationOnce(() => {
                throw busy("EBUSY");
            })
            .mockImplementation((from, to) => fs.renameSync(from, to));

        // Act
        creds.writeCredentials({ apiKey: "p4f_live_abc" }, { file, fsImpl: { ...fs, renameSync } });

        // Assert
        expect(renameSync).toHaveBeenCalledTimes(3);
        expect(fs.readFileSync(file, "utf8")).toBe("KHALA_API_KEY=p4f_live_abc\n");
        expect(fs.readdirSync(path.dirname(file))).toEqual(["credentials"]);
    });

    it("a rename that keeps failing throws and leaves no tmp file with the key behind", () => {
        // Arrange
        const renameSync = jest.fn(() => {
            throw Object.assign(new Error("EBUSY: resource busy or locked, rename"), { code: "EBUSY" });
        });

        // Act + Assert
        expect(() => creds.writeCredentials({ apiKey: "p4f_live_abc" }, { file, fsImpl: { ...fs, renameSync } })).toThrow("EBUSY");
        expect(renameSync.mock.calls.length).toBeGreaterThan(1);
        expect(fs.readdirSync(path.dirname(file))).toEqual([]);
    });

    it("removes an old tmp left by another write (it holds a key) and keeps a fresh one, which may be a write in progress", () => {
        // Arrange
        const dir = path.dirname(file);
        fs.mkdirSync(dir, { recursive: true });
        const old = path.join(dir, "credentials.4242.tmp");
        const fresh = path.join(dir, "credentials.4343.tmp");
        fs.writeFileSync(old, "KHALA_API_KEY=p4f_live_old\n");
        fs.writeFileSync(fresh, "KHALA_API_KEY=p4f_live_fresh\n");
        const anHourAgo = new Date(Date.now() - 3600_000);
        fs.utimesSync(old, anHourAgo, anHourAgo);

        // Act
        creds.writeCredentials({ apiKey: "p4f_live_abc" }, { file });

        // Assert
        expect(fs.readdirSync(dir).sort()).toEqual(["credentials", "credentials.4343.tmp"]);
    });

    it("an old tmp Windows still holds does not stop the login: the key is written and the tmp waits for the next write", () => {
        // Arrange
        const dir = path.dirname(file);
        fs.mkdirSync(dir, { recursive: true });
        const old = path.join(dir, "credentials.4242.tmp");
        fs.writeFileSync(old, "KHALA_API_KEY=p4f_live_old\n");
        const anHourAgo = new Date(Date.now() - 3600_000);
        fs.utimesSync(old, anHourAgo, anHourAgo);
        const unlinkSync = jest.fn((target) => {
            if (target === old) throw Object.assign(new Error("EPERM: operation not permitted, unlink"), { code: "EPERM" });
            return fs.unlinkSync(target);
        });

        // Act
        creds.writeCredentials({ apiKey: "p4f_live_abc" }, { file, fsImpl: { ...fs, unlinkSync } });

        // Assert
        expect(unlinkSync).toHaveBeenCalledWith(old);
        expect(fs.readFileSync(file, "utf8")).toBe("KHALA_API_KEY=p4f_live_abc\n");
        expect(fs.existsSync(old)).toBe(true);
    });

    it("a folder it cannot list does not stop the login", () => {
        // Arrange
        const readdirSync = jest.fn(() => {
            throw Object.assign(new Error("EACCES: permission denied, scandir"), { code: "EACCES" });
        });

        // Act
        creds.writeCredentials({ apiKey: "p4f_live_abc" }, { file, fsImpl: { ...fs, readdirSync } });

        // Assert
        expect(readdirSync).toHaveBeenCalled();
        expect(fs.readFileSync(file, "utf8")).toBe("KHALA_API_KEY=p4f_live_abc\n");
    });

    it("does not retry a rename that fails for another reason", () => {
        // Arrange
        const renameSync = jest.fn(() => {
            throw Object.assign(new Error("ENOENT: no such file or directory, rename"), { code: "ENOENT" });
        });

        // Act + Assert
        expect(() => creds.writeCredentials({ apiKey: "p4f_live_abc" }, { file, fsImpl: { ...fs, renameSync } })).toThrow("ENOENT");
        expect(renameSync).toHaveBeenCalledTimes(1);
        expect(fs.readdirSync(path.dirname(file))).toEqual([]);
    });

    it("replaces the key of an earlier login and keeps the other lines", () => {
        // Arrange
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, "# my comment\nKHALA_API_KEY=old\nKHALA_URL=http://old\n");

        // Act
        creds.writeCredentials({ apiKey: "p4f_live_new" }, { file });

        // Assert
        expect(fs.readFileSync(file, "utf8")).toBe("# my comment\nKHALA_API_KEY=p4f_live_new\nKHALA_URL=http://old\n");
    });

    it("closes an existing file and directory that were more open than 0600/0700", () => {
        // Arrange
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o755 });
        fs.chmodSync(path.dirname(file), 0o755);
        fs.writeFileSync(file, "KHALA_API_KEY=old\n");
        fs.chmodSync(file, 0o644);

        // Act
        creds.writeCredentials({ apiKey: "p4f_live_new" }, { file });

        // Assert
        expect(fs.statSync(file).mode & 0o777).toBe(0o600);
        expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
    });

    it("does not reuse a leftover .tmp that was more open — the key never sits in it", () => {
        // Arrange
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const tmp = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, "sobra");
        fs.chmodSync(tmp, 0o644);

        // Act
        creds.writeCredentials({ apiKey: "p4f_live_new" }, { file });

        // Assert
        expect(fs.existsSync(tmp)).toBe(false);
        expect(fs.readFileSync(file, "utf8")).toBe("KHALA_API_KEY=p4f_live_new\n");
        expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    });

    it("a repeated key line goes away: the reader takes the LAST one, so an old copy would win", () => {
        // Arrange
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, "KHALA_API_KEY=old1\nA=1\nKHALA_API_KEY=old2\n");

        // Act
        creds.writeCredentials({ apiKey: "p4f_live_new" }, { file });

        // Assert
        expect(fs.readFileSync(file, "utf8")).toBe("KHALA_API_KEY=p4f_live_new\nA=1\n");
    });

    it("writes the value literally, even with the $& and $' patterns of String.replace", () => {
        // Arrange
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, "KHALA_API_KEY=old\n");

        // Act
        creds.writeCredentials({ apiKey: "abc$&def$'x" }, { file });

        // Assert
        expect(fs.readFileSync(file, "utf8")).toBe("KHALA_API_KEY=abc$&def$'x\n");
    });

    it("rejects a missing key, a key with a line break and a non-http url — without echoing the key", () => {
        // Act / Assert
        expect(() => creds.writeCredentials({ apiKey: "" }, { file })).toThrow("missing or invalid api-key");
        expect(() => creds.writeCredentials({ apiKey: "p4f_live_x\nKHALA_URL=http://evil" }, { file })).toThrow(/invalid api-key/);
        expect(() => creds.writeCredentials({ apiKey: "p4f_live_secret", url: "file:///etc" }, { file })).toThrow("invalid URL");
        expect(() => creds.writeCredentials({ apiKey: "p4f_live_secret", url: "javascript:x" }, { file })).toThrow(
            expect.objectContaining({ message: expect.not.stringContaining("p4f_live_secret") })
        );
        expect(fs.existsSync(file)).toBe(false);
    });
});

describe("machine-credentials — process called by the bar", () => {
    it("reads { apiKey, url } from stdin, saves and prints the path, exit 0", async () => {
        // Arrange
        const out = sink();
        const errOut = sink();

        // Act
        const code = await creds.main(Readable.from([JSON.stringify({ apiKey: "p4f_live_abc", url: "http://localhost:5001" })]), out, errOut, { file });

        // Assert
        expect(code).toBe(0);
        expect(out.text()).toBe(`${file}\n`);
        expect(errOut.text()).toBe("");
        expect(fs.readFileSync(file, "utf8")).toContain("KHALA_API_KEY=p4f_live_abc");
    });

    it("answers exit 1 with the reason for input that is not JSON or has no key", async () => {
        // Arrange
        const errOut = sink();
        const errOut2 = sink();

        // Act
        const notJson = await creds.main(Readable.from(["not json"]), sink(), errOut, { file });
        const noKey = await creds.main(Readable.from(["{}"]), sink(), errOut2, { file });

        // Assert
        expect(notJson).toBe(1);
        expect(errOut.text()).toBe("input is not JSON\n");
        expect(noKey).toBe(1);
        expect(errOut2.text()).toBe("missing or invalid api-key\n");
        expect(fs.existsSync(file)).toBe(false);
    });

    it("answers the reason in Portuguese when KHALA_LANG is pt-BR", async () => {
        // Arrange
        const notJson = sink();
        const noKey = sink();
        const badUrl = sink();
        const env = { KHALA_LANG: "pt-BR" };

        // Act
        await creds.main(Readable.from(["not json"]), sink(), notJson, { file, env });
        await creds.main(Readable.from(["{}"]), sink(), noKey, { file, env });
        await creds.main(Readable.from([JSON.stringify({ apiKey: "p4f_live_x", url: "ftp://x" })]), sink(), badUrl, { file, env });

        // Assert
        expect(notJson.text()).toBe("a entrada não é JSON\n");
        expect(noKey.text()).toBe("api-key ausente ou inválida\n");
        expect(badUrl.text()).toBe("URL inválida\n");
        expect(fs.existsSync(file)).toBe(false);
    });

    it("prints an unexpected failure as is, in English", async () => {
        // Arrange
        const errOut = sink();
        const fsImpl = { ...fs, mkdirSync: () => { throw new Error("EACCES: permission denied"); } };

        // Act
        const code = await creds.main(Readable.from([JSON.stringify({ apiKey: "p4f_live_x" })]), sink(), errOut, { file, fsImpl, env: { KHALA_LANG: "pt-BR" } });

        // Assert
        expect(code).toBe(1);
        expect(errOut.text()).toBe("EACCES: permission denied\n");
    });

    it("runs as a real process: the key goes through stdin, never through argv", () => {
        // Arrange / Act
        const { spawnSync } = require("child_process");
        const result = spawnSync(process.execPath, [path.join(__dirname, "../hooks/machine-credentials.js")], {
            input: JSON.stringify({ apiKey: "p4f_live_proc", url: "http://localhost:5001" }),
            env: { ...process.env, KHALA_CREDENTIALS_FILE: file },
            encoding: "utf8",
        });

        // Assert
        expect(result.status).toBe(0);
        expect(fs.readFileSync(file, "utf8")).toContain("KHALA_API_KEY=p4f_live_proc");
        expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    });
});
