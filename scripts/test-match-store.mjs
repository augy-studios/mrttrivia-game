// The remembered online match: fresh for 15 minutes, by role, and only when
// well formed. Pure; see main-site/js/match-store.js.
import assert from "node:assert/strict";
import { MATCH_MAX_AGE_MS, freshMatch } from "../main-site/js/match-store.js";

const now = 1_000_000_000;
const host = { role: "host", code: "ABC123", size: 4, at: now };
assert.equal(freshMatch(host, now), host);
assert.equal(freshMatch(host, now + MATCH_MAX_AGE_MS), host, "exactly 15 minutes is still fresh");
assert.equal(freshMatch(host, now + MATCH_MAX_AGE_MS + 1), null, "older than 15 minutes");
assert.equal(freshMatch(host, now - 120000), null, "from the future");
assert.equal(freshMatch(host, now, "guest"), null, "a host match is not a guest's");
assert.equal(freshMatch({ ...host, role: "guest" }, now, "guest")?.code, "ABC123");
for (const bad of [null, undefined, 5, "x", {}, { ...host, at: "now" }, { ...host, code: 7 }, { ...host, role: "boss" }]) {
  assert.equal(freshMatch(bad, now), null);
}
console.log("match store ok: fresh for 15 minutes, by role, malformed rejected");
