"use strict";

// What the API may say about a project for this account (`projectAccess` of
// `GET /context/session-start`). The single definition: the session start, the local store,
// the bar state and `project-access.js` read it from here. No dependencies, so a test that
// mocks `local-store.js` still gets the real list.

/** The three known values; anything else (old API, odd value) means "unknown". */
const ACCESS_VALUES = Object.freeze(new Set(["open", "member", "none"]));

/** The value of a project restricted for this account: nothing is stored or sent. */
const RESTRICTED = "none";

module.exports = { ACCESS_VALUES, RESTRICTED };
