// The online match a tab remembers, so a reload can reopen it. Pure: the
// callers read and write session storage (key MATCH_KEY in js/host.js).
// Nothing here touches the page, so scripts/test-match-store.mjs runs it.

export const MATCH_MAX_AGE_MS = 15 * 60 * 1000;

// The saved match if it is well formed, newer than 15 minutes and, when a
// role is asked for, that role's. Anything else is null.
export function freshMatch(saved, now = Date.now(), role = null) {
  if (!saved || typeof saved !== "object" || typeof saved.code !== "string") return null;
  if (typeof saved.at !== "number") return null;
  const age = now - saved.at;
  if (age < -60000 || age > MATCH_MAX_AGE_MS) return null;
  if (saved.role !== "host" && saved.role !== "guest") return null;
  if (role && saved.role !== role) return null;
  return saved;
}

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// The ranked game the host's tab saved with its match (see saveRanked in
// js/host.js), if it is well formed, else null. A reload hands it back to
// resumeRanked, which asks the server where the host's own run stands.
// `cleanName` tidies a player's name.
export function validRanked(r, { total = 10, maxPlayers = 8, cleanName = (n) => String(n ?? "") } = {}) {
  if (!r || typeof r !== "object") return null;
  if (typeof r.race !== "string" || !ID.test(r.race) || typeof r.run !== "string" || !ID.test(r.run)) return null;
  return {
    race: r.race,
    run: r.run,
    index: Number.isInteger(r.index) ? Math.max(0, Math.min(total, r.index)) : 0,
    qid: typeof r.qid === "string" ? r.qid : null,
    shownAt: Number.isFinite(r.shownAt) ? r.shownAt : 0,
    phase: typeof r.phase === "string" ? r.phase : "question",
    runScore: Number.isFinite(r.runScore) ? r.runScore : 0,
    players: (Array.isArray(r.players) ? r.players : [])
      .filter((p) => p && typeof p.seat === "string" && Number.isFinite(p.score))
      .slice(0, maxPlayers)
      .map((p) => ({ seat: p.seat, name: cleanName(p.name), score: Math.max(0, Math.min(1e6, p.score)) })),
  };
}

// What a hosting tab keeps for its own reload: the mode and the code to host
// again on. Same 15 minute limit as a match; anything else is null.
export function packReload(mode, code, now = Date.now()) {
  return JSON.stringify({ mode, code, at: now });
}

export function freshReload(raw, now = Date.now()) {
  let r;
  try {
    r = JSON.parse(raw ?? "null");
  } catch {
    return null;
  }
  if (!r || typeof r !== "object" || typeof r.code !== "string" || typeof r.at !== "number") return null;
  if (r.mode !== "controller" && r.mode !== "party") return null;
  const age = now - r.at;
  return age < -60000 || age > MATCH_MAX_AGE_MS ? null : r;
}
