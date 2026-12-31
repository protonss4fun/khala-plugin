"use strict";

// THE DAY OF THE SMART QUOTA — São Paulo's, the same the Khala API and the portal use.
//
// The caps are per day, and a UTC day would turn at 21:00 there, in the middle of someone's work. Only the split by role and
// the cap of the day use it: the session's totals keep the UTC day (usage-transcript.js).
//
// Native modules only (hooks/ has no node_modules).

const TIME_ZONE = "America/Sao_Paulo";
const FORMAT = new Intl.DateTimeFormat("en-US", { timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" });

// By parts: the text of a locale changes with the ICU this Node was built with.
/** The day "YYYY-MM-DD" of a moment, in São Paulo. @param {number} ms */
const quotaDayOf = (ms) => {
    const part = Object.fromEntries(FORMAT.formatToParts(new Date(ms)).map(({ type, value }) => [type, value]));
    return `${part.year}-${part.month}-${part.day}`;
};

module.exports = { quotaDayOf };
