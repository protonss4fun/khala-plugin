"use strict";

const MAX_INT32 = 2 ** 31 - 1;

/**
 * Reads a positive integer setting from the environment. A missing, empty, non-numeric, zero or
 * negative value falls back to the default: `KHALA_CONTEXT_TIMEOUT_MS=abc` must not turn into
 * `NaN` (a timer that fires at once) and `0` must not turn a limit off.
 * @param {string} name
 * @param {number} fallback
 * @param {object} [env=process.env]
 * @returns {number}
 */
function positiveIntEnv(name, fallback, env = process.env) {
    const raw = env[name];
    if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
    const value = Number(String(raw).trim());
    // Above 2^31 - 1 a Node timer fires at once: such a value is as wrong as a negative one.
    return Number.isInteger(value) && value > 0 && value <= MAX_INT32 ? value : fallback;
}

module.exports = { positiveIntEnv };
