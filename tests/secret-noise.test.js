"use strict";

// What the secret rules mask and the session does not warn about (hooks/secret-noise.js). Every
// value here is made up.

const { findSecrets, maskSecrets } = require("../hooks/secret-rules");

const UUID = "00000000-0000-4000-8000-000000000001";
const HEX = "9f3a1c77be20d4458a61f0c2";
const LIVE = `sk_${"live"}_`;

describe("masked, with no warning", () => {
    it.each([
        ["the name inside an ARN", `"arn:aws:secretsmanager:us-east-1:000000000000:secret:shop/payments-a1B2c3"`],
        ["a branch or a folder named after a credential", `refactor/drop-old-partner-secret:docs/hooks2/${HEX}`],
        ["the words a pattern looks for", `SECRET_KEYS = "password2|secret|token"`],
        ["the rule of a password", `PASSWORD = "^(?=.*[0-9])(?=.*[a-z]).{8,}$"`],
        ["the key of a record", `"dictKey":"${UUID}"`],
        ["a marker for none", "NO_CREDENTIAL = -999999L;"],
        ["a token cut short in a text", `"access_token": "${HEX}..."`],
        ["the version range of a package", `"@aws-sdk/client-secrets-manager": "^3.972.0"`],
        ["a reference to a key", `SIGNING_KEY_REF = "${HEX}"`],
        ["where a credential comes from", "credential_source = Ec2InstanceMetadata2"],
        ["a value already masked by the product", `apiKeyMasked: "p4f1...9f3a"`],
        ["a row, cache or file key", `"Key":"a1b2c3/${HEX}"`],
        ["the name of a header", `X_PARTNER_SECRET = "X-Partner-Secret"`],
        ["the name of a reason", `REASON_CREDENTIAL_EXPIRED = "credential-expired"`],
        ["an expression in code", "let clientSecret = randomBytes32;"],
        ["a call cut at the space", "secretKey: Joi.string().max(255).messages({ a: 1 })"],
        ["the name of a test in a report", "CartApiIT.shouldDropOnlyTheOldestSecret=12.345678"],
        ["a value that says it is made up", `clientSecret: "segredo-ficticio-123"`],
        ["a key cut short in a text", `const apiKey = "${LIVE}9f3a1c77be..."`],
        ["a key with an obvious sequence", `const apiKey = "${LIVE}abc123def456"`],
        ["the default login of a local database", "postgres://postgres:postgres@localhost:5432/shop"],
        ["an address that shows where the user goes", "https://usuario:Merch4nt!9@shop.local/x"],
        ["the header and footer of a key in a message", '"expected -----BEGIN PRIVATE KEY----- and -----END PRIVATE KEY-----"'],
    ])("%s", (_name, text) => {
        expect(findSecrets(text)).toEqual([]);
    });
});

// Each case left out next to a look-alike that must go on warning.
describe("one and not the other", () => {
    const PEM = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7";
    const begin = "-----BEGIN PRIVATE KEY-----";
    const end = "-----END PRIVATE KEY-----";

    it.each([
        ["a temporary password", `TEMPORARY_PASSWORD = "senha-ficticia-1"`, `TEMPORARY_PASSWORD = "Xk9#mP2q!rT7z"`],
        ["a token made of words", `TOKEN = "eyJhbGciOiJIUzI1NiJ9.payload.signature"`, `TOKEN = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl9x"`],
        ["what an assertion says", "AssertionError [ERR_ASSERTION]: showShopCredential: x-actor-name", `AssertionError [ERR_ASSERTION]: showShopCredential: ${HEX}`],
        ["a message before a real key", `"expected the ${begin} header and ${end}"`, `"expected the ${begin} header"\n${begin}\n${PEM}\n${end}`],
    ])("%s", (_name, silent, warned) => {
        expect(findSecrets(silent)).toEqual([]);
        expect(maskSecrets(silent)).toContain("••••");
        expect(findSecrets(warned)).toHaveLength(1);
    });
});

describe("still a warning", () => {
    it.each([
        ["a client secret in code", `const CLIENT_SECRET = "${UUID}";`],
        ["a variable without quotes", `CLIENT_SECRET=${UUID}`],
        ["a name with key at its end", `"shop-app-key": "${HEX}"`],
        ["a declaration with quotes", `let clientSecret = "${HEX}"`],
        ["a common password", "DB_PASSWORD=Senha@123456"],
        ["a live key", `${LIVE}9f3a1c77be20d445`],
        ["an address with its own password", "postgres://shop:Merch4nt!9@localhost:5432/shop"],
        ["a password at the end of a sentence", "DB_PASSWORD=Merch4nt!9..."],
        ["a property with a long name", `spring.cloud.aws.credentials.secret.key=${HEX}`],
    ])("%s", (_name, text) => {
        expect(findSecrets(text)).toHaveLength(1);
    });

    it("what is not warned about is masked all the same", () => {
        expect(maskSecrets(`SIGNING_KEY_REF = "${HEX}"`)).not.toContain(HEX);
        expect(maskSecrets("postgres://postgres:postgres@localhost")).toContain("postgres:••••@");
    });
});
