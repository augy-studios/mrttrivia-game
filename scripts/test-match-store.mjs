// The remembered online match: fresh for 15 minutes, by role, and only when
// well formed. Pure; see main-site/js/match-store.js.
import assert from "node:assert/strict";
import { MATCH_MAX_AGE_MS, freshMatch, freshReload, packReload, validRanked } from "../main-site/js/match-store.js";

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

// The ranked game saved for a host reload.
const id = (n) => `${String(n).repeat(8)}-1111-4111-8111-${String(n).repeat(12)}`;
const saved = { race: id(1), run: id(2), index: 4, qid: "q-1", shownAt: 5, phase: "question", runScore: 310, players: [{ seat: "seat-one-aa", name: " Ann ", score: 120 }, { seat: 7, score: 1 }, null] };
const ok = validRanked(saved, { total: 10, maxPlayers: 8, cleanName: (n) => n.trim() });
assert.equal(ok.run, id(2));
assert.equal(ok.race, id(1));
assert.equal(ok.index, 4);
assert.equal(ok.runScore, 310);
assert.deepEqual(ok.players, [{ seat: "seat-one-aa", name: "Ann", score: 120 }], "malformed players are dropped");
assert.equal(validRanked({ ...saved, index: 99 }).index, 10, "the question number is capped");
assert.equal(validRanked({ ...saved, run: "nope" }), null, "a run id that is not one");
assert.equal(validRanked({ ...saved, race: 5 }), null);
for (const bad of [null, undefined, "x", 3, {}]) assert.equal(validRanked(bad), null);
assert.equal(validRanked({ ...saved, players: Array.from({ length: 20 }, (_, i) => ({ seat: `seat-${i}-aaaa`, name: "x", score: 1 })) }).players.length, 8);
// The host's reload record.
const rec = packReload("party", "ABC123", now);
assert.equal(freshReload(rec, now + 1000).code, "ABC123");
assert.equal(freshReload(rec, now + MATCH_MAX_AGE_MS + 1), null, "reload record older than 15 minutes");
assert.equal(freshReload(packReload("other", "ABC123", now), now), null);
assert.equal(freshReload(null, now), null);
assert.equal(freshReload("nope", now), null);
console.log("match store ok: fresh for 15 minutes, by role, malformed rejected, ranked state checked");
