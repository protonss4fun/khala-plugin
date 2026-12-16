"use strict";

// The local secret rules (hooks/secret-rules.js). The cases are the API's own file, copied as it is:
// `session` is the option the plugin must report (null = no warning).

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { findSecrets, maskSecrets } = require("../hooks/secret-rules");

const FIXTURE = path.join(__dirname, "fixtures", "secret-cases.json");
// sha256 of api/tests/fixtures/secret-cases.json in the API repository: change both files together.
const FIXTURE_SHA256 = "51429aa753c715efff8e05f7c02ddbb2822916fec1fa44b8af2fcb6a5bf055b7";
const cases = JSON.parse(fs.readFileSync(FIXTURE, "utf8"));
const UUID = "00000000-0000-4000-8000-000000000001";
const PRIVATE_KEY = "-----BEGIN RSA PRIVATE KEY-----\nMIIFAKEFAKEFAKE0123\nFAKE\n-----END RSA PRIVATE KEY-----";

describe("secret rules shared with the API", () => {
    it("uses the same cases as the API", () => {
        expect(crypto.createHash("sha256").update(fs.readFileSync(FIXTURE)).digest("hex")).toBe(FIXTURE_SHA256);
    });

    it.each(cases)("$name", ({ text, session }) => {
        const found = findSecrets(text);
        expect(found[0] ? found[0].option : null).toBe(session);
    });

    it.each(cases.filter((item) => item.api === "mask"))("masks: $name", ({ text }) => {
        const masked = maskSecrets(text);
        expect(masked).toContain("••••");
        expect(masked).not.toBe(text);
    });

    it.each(cases.filter((item) => item.api === "clean"))("leaves as it is: $name", ({ text }) => {
        expect(maskSecrets(text)).toBe(text);
    });
});

describe("findSecrets", () => {
    it("says the rule, the option, the field and the line, never the value", () => {
        const found = findSecrets(`const a = 1;\nconst CLIENT_SECRET = "${UUID}";\n`);

        expect(found).toEqual([{ rule: "credential_value", option: "api_key", field: "CLIENT_SECRET", line: 2 }]);
        expect(JSON.stringify(found)).not.toContain(UUID);
    });

    it("keeps the line numbers after a private key of several lines", () => {
        const found = findSecrets(`${PRIVATE_KEY}\nDB_PASSWORD=Merch4nt!9\n`);

        expect(found.map(({ option, line }) => [option, line])).toEqual([["certificate", 1], ["login", 5]]);
    });

    it("sees what comes after a private key cut short", () => {
        const found = findSecrets("-----BEGIN PRIVATE KEY-----\nMIIFAKEFAKEFAKE0123\n\nDB_PASSWORD=Merch4nt!9");

        expect(found).toEqual([{ rule: "password_value", option: "login", field: "DB_PASSWORD", line: 4 }]);
    });

    it("takes the field from what comes before a key of a known format", () => {
        const key = `sk_${"live"}_Ab12Cd34Ef56Gh78`;

        expect(findSecrets(`"stripeKey": "${key}"`)[0]).toMatchObject({ rule: "stripe_key", field: "stripeKey" });
        expect(findSecrets(`the key ${key} leaked`)[0]).toMatchObject({ rule: "stripe_key", field: null });
    });

    it("drops the file and line that grep puts before a context line", () => {
        expect(findSecrets(`src/auth.js-12-CLIENT_SECRET=${UUID}`)[0].field).toBe("CLIENT_SECRET");
    });

    it.each([
        ["mysql", "database"],
        ["postgres", "database"],
        ["postgresql", "database"],
        ["mongodb", "database"],
        ["mongodb+srv", "database"],
        ["redis", "database"],
        ["amqp", "database"],
        ["sqlserver", "database"],
        ["https", "credential_link"],
        ["ftp", "credential_link"],
    ])("a %s:// address with a password is %s", (scheme, option) => {
        expect(findSecrets(`${scheme}://app:Merch4nt!9@db.example/x`)[0].option).toBe(option);
    });

    it.each([
        ["a test key", `pk_${"test"}_Ab12Cd34Ef56Gh78`],
        ["a publishable key", `pk_${"live"}_Ab12Cd34Ef56Gh78`],
        ["the example key of the AWS docs", "AKIAIOSFODNN7EXAMPLE"],
    ])("says nothing about %s, and still masks it", (_name, text) => {
        expect(findSecrets(text)).toEqual([]);
        expect(maskSecrets(text)).toContain("••••");
    });

    it.each([undefined, null, 42, "", {}])("finds nothing in %p", (value) => {
        expect(findSecrets(value)).toEqual([]);
        expect(maskSecrets(value)).toBe("");
    });
});

describe("maskSecrets", () => {
    it("never leaves part of the value", () => {
        const masked = maskSecrets(`CLIENT_SECRET = "${UUID}" token=Abcd1234Efgh5678Ijkl`);

        expect(masked).toBe('CLIENT_SECRET = "••••" token=••••');
    });

    it("masks all of a value longer than the ceiling of one read", () => {
        const masked = maskSecrets(`DB_PASSWORD=${"Merch4nt!".repeat(60)} next`);

        expect(masked).toBe("DB_PASSWORD=•••• next");
    });

    it("sees the secret inside a value that is none", () => {
        expect(findSecrets("secret: ./a/pwd=Xk9mP2q")).toEqual([{ rule: "password_value", option: "login", field: "pwd", line: 1 }]);
    });

    it("masks card and CPF numbers too", () => {
        expect(maskSecrets("card 4111 1111 1111 1111 of 123.456.789-09")).toBe("card •••• of ••••");
    });
});

describe("cost", () => {
    // CPU time, not wall clock: other processes of the machine must not fail the test.
    const cpuMs = (run) => {
        const start = process.cpuUsage();
        run();
        const used = process.cpuUsage(start);
        return (used.user + used.system) / 1000;
    };
    const SIZE = 512 * 1024;
    const line = 'const cacheKey = buildKey(options.token, "users"); // password: required, api_key_count=12\n';

    it.each([
        ["ordinary code", line],
        ["one long line", "a"],
        ["names without a value", "password_"],
        ["separators", ":="],
        ["open private keys", "-----BEGIN PRIVATE KEY-----"],
        ["addresses", "http://a:"],
        ["e-mails", "a@b.co / "],
        ["curl calls", "curl -u a:"],
        ["open values", "password=("],
        ["names after names", "secret:secret:"],
    ])("reads 512 KB of %s in linear time", (_name, unit) => {
        const costOf = (size) => {
            const text = unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
            return Math.min(...[1, 2, 3].map(() => cpuMs(() => findSecrets(text))));
        };
        costOf(SIZE / 4); // warms up

        // Four times the text costs about 4 times, where a quadratic rule costs 16. A ratio, and not
        // milliseconds: a slow machine or the coverage slows both. The 50 ms absorb the noise of short runs.
        expect(costOf(SIZE)).toBeLessThan(8 * costOf(SIZE / 4) + 50);
    });
});
