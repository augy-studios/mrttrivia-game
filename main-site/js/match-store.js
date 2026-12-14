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
