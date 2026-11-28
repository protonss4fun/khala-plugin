"use strict";

const fs = require("fs");
const path = require("path");

const { resolveLocale, format, translator, LOCALES } = require("../hooks/i18n");

describe("i18n — resolveLocale", () => {
    it.each([
        [{}, "en"],
        [{ KHALA_LANG: "pt-BR" }, "pt-BR"],
        [{ KHALA_LANG: "pt" }, "pt-BR"],
        [{ KHALA_LANG: "en", LANG: "pt_BR.UTF-8" }, "en"],
        [{ LANG: "pt_BR.UTF-8" }, "pt-BR"],
        [{ LANG: "pt_PT.UTF-8" }, "pt-BR"],
        [{ LANG: "en_US.UTF-8" }, "en"],
        [{ LC_ALL: "en_US.UTF-8", LANG: "pt_BR.UTF-8" }, "en"],
        [{ LC_MESSAGES: "pt_BR", LANG: "en_US" }, "pt-BR"],
        [{ LC_ALL: "C", LANG: "pt_BR.UTF-8" }, "pt-BR"],
        [{ LC_ALL: "C.UTF-8" }, "en"],
        [{ LANG: "fr_FR.UTF-8" }, "en"],
        [{ KHALA_LANG: "xx", LANG: "pt_BR" }, "pt-BR"],
        [{ LANG: "portuguese" }, "en"],
    ])("%j → %s", (env, expected) => {
        // Arrange / Act / Assert
        expect(resolveLocale(env)).toBe(expected);
    });
});

describe("i18n — format", () => {
    const catalog = {
        en: { hello: "Hello, {name}", files: ({ n }) => (n === 1 ? "1 file" : `${n} files`), onlyEn: "only English" },
        "pt-BR": { hello: "Olá, {name}", files: ({ n }) => (n === 1 ? "1 arquivo" : `${n} arquivos`) },
    };

    it("fills placeholders in the chosen locale", () => {
        // Arrange / Act / Assert
        expect(format(catalog, "pt-BR", "hello", { name: "Ana" })).toBe("Olá, Ana");
        expect(format(catalog, "en", "hello", { name: "Ana" })).toBe("Hello, Ana");
    });

    it("calls function messages for plurals", () => {
        // Arrange / Act / Assert
        expect(format(catalog, "pt-BR", "files", { n: 2 })).toBe("2 arquivos");
        expect(format(catalog, "en", "files", { n: 1 })).toBe("1 file");
    });

    it("falls back to English and then to the key itself", () => {
        // Arrange / Act / Assert
        expect(format(catalog, "pt-BR", "onlyEn")).toBe("only English");
        expect(format(catalog, "pt-BR", "missing")).toBe("missing");
    });

    it("keeps a placeholder that has no value", () => {
        // Arrange / Act / Assert
        expect(format(catalog, "en", "hello")).toBe("Hello, {name}");
    });

    it("binds the locale once with translator", () => {
        // Arrange
        const t = translator(catalog, { LANG: "pt_BR.UTF-8" });

        // Act / Assert
        expect(t.locale).toBe("pt-BR");
        expect(t("hello", { name: "Bia" })).toBe("Olá, Bia");
    });
});

describe("i18n — every catalog has every key in every locale", () => {
    const dir = path.join(__dirname, "..", "hooks", "messages");
    const catalogs = fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith(".js")) : [];

    /** The placeholders a string message uses, sorted. */
    const placeholders = (message) => (typeof message === "string" ? [...message.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]).sort() : null);

    it.each(catalogs.length ? catalogs : ["(none yet)"])("%s", (name) => {
        if (!catalogs.length) return;
        // Arrange
        const catalog = require(path.join(dir, name));

        // Act
        const keysByLocale = LOCALES.map((locale) => Object.keys(catalog[locale] || {}).sort());

        // Assert
        for (const keys of keysByLocale) expect(keys).toEqual(keysByLocale[0]);
        for (const key of keysByLocale[0]) {
            const kinds = LOCALES.map((locale) => typeof catalog[locale][key]);
            expect(new Set(kinds).size).toBe(1);
            expect(placeholders(catalog["pt-BR"][key])).toEqual(placeholders(catalog.en[key]));
        }
    });
});
