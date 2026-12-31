"use strict";

// Spanish (`es`): its detection, the shape of every catalog against English, and what the
// person reads in Spanish (session-start digest, /khala:share, the Grok denial line).

const fs = require("fs");
const path = require("path");

const { resolveLocale, localeOf, LOCALES } = require("../hooks/i18n");
const sessionStart = require("../hooks/session-start");
const khalaShare = require("../scripts/khala-share");
const agentIo = require("../hooks/agent-io");
const entry = require("../hooks/agent-hook");
const grok = require("../hooks/agents/grok");

const ES = { KHALA_LANG: "es" };

describe("i18n — Spanish detection", () => {
    it.each([
        [{ KHALA_LANG: "es" }, "es"],
        [{ KHALA_LANG: "ES" }, "es"],
        [{ LANG: "es_ES.UTF-8" }, "es"],
        [{ LANG: "es_MX.UTF-8" }, "es"],
        [{ LC_MESSAGES: "es_AR", LANG: "en_US" }, "es"],
        [{ LC_ALL: "es_CO.UTF-8", LANG: "pt_BR.UTF-8" }, "es"],
        [{ LC_ALL: "C", LANG: "es_ES" }, "es"],
        [{ KHALA_LANG: "en", LANG: "es_ES.UTF-8" }, "en"],
        [{ KHALA_LANG: "xx", LANG: "es_CL" }, "es"],
        [{ LANG: "spanish" }, "en"],
        [{ LANG: "est_EE.UTF-8" }, "en"],
    ])("%j → %s", (env, expected) => {
        // Arrange / Act / Assert
        expect(resolveLocale(env)).toBe(expected);
    });

    it("names es among the supported locales and reads es@euro as Spanish", () => {
        // Arrange / Act / Assert
        expect(LOCALES).toContain("es");
        expect(localeOf("es@euro")).toBe("es");
    });
});

describe("i18n — every locale says the same thing as English", () => {
    const dir = path.join(__dirname, "..", "hooks", "messages");
    const catalogs = fs.readdirSync(dir).filter((name) => name.endsWith(".js"));
    const placeholders = (message) => [...String(message).matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]).sort();
    const cases = catalogs.flatMap((name) => LOCALES.filter((locale) => locale !== "en").map((locale) => [name, locale]));

    it.each(cases)("%s in %s has English's keys, kinds and placeholders, and no empty entry", (name, locale) => {
        // Arrange
        const catalog = require(path.join(dir, name));
        const en = catalog.en;
        const other = catalog[locale];

        // Act
        const missing = Object.keys(en).filter((key) => !Object.prototype.hasOwnProperty.call(other, key));
        const extra = Object.keys(other).filter((key) => !Object.prototype.hasOwnProperty.call(en, key));
        const strings = Object.keys(en).filter((key) => typeof en[key] === "string");

        // Assert
        expect({ missing, extra }).toEqual({ missing: [], extra: [] });
        for (const key of Object.keys(en)) expect(`${key}:${typeof other[key]}`).toBe(`${key}:${typeof en[key]}`);
        for (const key of strings) expect(`${key}:${placeholders(other[key])}`).toBe(`${key}:${placeholders(en[key])}`);
        for (const key of strings) expect(`${key}:${other[key].trim() ? "filled" : "empty"}`).toBe(`${key}:filled`);
    });
});

describe("session-start — Spanish (KHALA_LANG=es)", () => {
    const NOW = new Date("2026-10-19T22:40:00Z");
    const items = [
        { id: "o1", type: "feature", title: "Nueva ruta", projectId: "core", createdAt: "2026-10-16T12:00:00Z", files: ["a.js"] },
        { id: "o2", type: "bugfix", title: "Corrige el trace", projectId: "core", createdAt: "2026-10-17T12:00:00Z" },
    ];

    it("formats numbers and dates the Spanish way", () => {
        // Arrange / Act / Assert
        expect(sessionStart.formatNumber(169821, ES)).toBe("169.821");
        expect(sessionStart.formatDateLong("2026-07-17T12:00:00.000Z", ES)).toBe("17 de julio de 2026");
    });

    it("spells out the type labels and the legend in Spanish", () => {
        // Arrange / Act / Assert
        expect(sessionStart.typeLabel("bugfix", ES)).toBe("Corrección");
        expect(sessionStart.buildLegend(["decision", "discovery", "feature"], ES)).toBe("Leyenda: ◆ Funcionalidad · ⚖ Decisión · ○ Descubrimiento");
    });

    it("writes the console summary in Spanish, with plurals and the dd/mm/yyyy stamp", () => {
        // Act
        const two = sessionStart.formatSummary(items, 2527, "mi-app", { color: false, now: NOW, env: ES });
        const one = sessionStart.formatSummary(items.slice(0, 1), 2527, "mi-app", { color: false, now: NOW, env: ES });
        const empty = sessionStart.formatSummary([], 0, "", { color: false, now: NOW, env: ES });

        // Assert
        expect(two.split("\n")[0]).toMatch(/^\[mi-app\] memoria de Khala · 19\/10\/2026 \d{2}:40$/);
        expect(two).toMatch(/Cargado\s+2 observaciones · ~\S+ tokens en el contexto/);
        expect(one).toMatch(/Cargado\s+1 observación · /);
        expect(empty).toContain("[equipo] memoria de Khala");
        expect(empty).toContain("Todavía no hay observaciones en el equipo");
    });
});

describe("session-start — Spanish plurals and the offline banner", () => {
    const items = [{ id: "o1", type: "feature", title: "Nueva ruta", projectId: "core", createdAt: "2026-10-16T12:00:00Z" }];
    const summary = (counts, offline) =>
        sessionStart.formatSummary(items, 100, "mi-app", { color: false, now: new Date("2026-10-19T22:40:00Z"), env: ES, freshness: { counts, statuses: new Map() }, offline });

    it("agrees in number: one vigente/desactualizada, two vigentes/desactualizadas", () => {
        // Act
        const one = summary({ fresh: 1, stale: 1, unverifiable: 1 });
        const two = summary({ fresh: 2, stale: 2, unverifiable: 0 });

        // Assert
        expect(one).toContain("1 vigente · 1 desactualizada · 1 sin archivo");
        expect(two).toContain("2 vigentes · 2 desactualizadas");
    });

    it("says Khala is offline in Spanish, with the date of the local copy", () => {
        // Act
        const text = summary({ fresh: 0, stale: 0, unverifiable: 0 }, { savedAt: "2026-11-02T15:00:00.000Z" });

        // Assert
        expect(text).toMatch(/Khala está fuera de línea · copia local del 2 de noviembre de 2026, \d{2}:00/);
    });
});

describe("khala-share — Spanish (KHALA_LANG=es)", () => {
    it("describes both states and the missing key in Spanish", async () => {
        // Arrange
        const lines = [];
        const err = { write: (s) => lines.push(s) };

        // Act
        const on = khalaShare.statusLine({ sharedConsciousness: true, tenantId: "aurora" }, ES);
        const off = khalaShare.statusLine({ sharedConsciousness: false }, ES);
        await khalaShare.run([], ES, { write() {} }, err, {});

        // Assert
        expect(on).toContain("ACTIVADA");
        expect(on).toContain("aurora");
        expect(off).toContain(
            "DESACTIVADA. Tus sesiones empiezan sin el resumen del equipo, y lo que aprenden por su cuenta se descarta. " +
                "La IA sigue consultando la memoria, y lo que pides guardar sigue yendo al equipo."
        );
        expect(lines.join("")).toContain("KHALA_API_KEY no está configurada");
    });
});

describe("agent-io — the denial line the person reads, in their language", () => {
    const deny = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "Map of big.js" } };

    it.each([
        [{ KHALA_LANG: "en" }, "Khala Prism: the whole read was denied; the agent got the file's map instead."],
        [{ KHALA_LANG: "pt-BR" }, "Khala Prism: a leitura inteira foi negada; o agente recebeu o mapa do arquivo no lugar."],
        [{ LANG: "es_MX.UTF-8" }, "Khala Prism: se denegó la lectura completa; el agente recibió el mapa del archivo en su lugar."],
    ])("%j", (env, userMessage) => {
        // Act
        const output = agentIo.formatOutput(deny, grok, env);

        // Assert
        expect(output).toEqual({ permission: "deny", agent_message: "Map of big.js", user_message: userMessage });
    });

    it("takes the language from the environment agent-hook runs in", async () => {
        // Arrange
        const module = { run: async (env, out) => out.write(`${JSON.stringify(deny)}\n`) };
        const input = JSON.stringify({ hook_event_name: "preToolUse", conversation_id: "c1", tool_name: "Read", tool_input: { path: "big.js" } });
        const out = { data: "", write(text) { this.data += text; } };

        // Act
        const answer = await entry.run(["read-gate", "--agent", "grok"], { KHALA_LANG: "es" }, out, { input, modules: { "read-gate": module } });

        // Assert
        expect(answer.user_message).toMatch(/^Khala Prism: se denegó la lectura completa/);
        expect(answer.agent_message).toBe("Map of big.js");
    });
});
