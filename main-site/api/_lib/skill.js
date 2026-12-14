// A player's skill for online matches: a percentile from 0 (weakest) to 1
// (best), or null when this browser has no ranked games here.
//
// Worked out in the database (mrtfacts_match_skill, migrations/006) from the
// leaderboard runs this client_key played, never from anything the browser
// sends. A database without that function yet, or any other failure, gives
// null, and the player is matched as unrated.

import { rpc } from "./supabase.js";

export async function skillFor(clientKey) {
  try {
    const value = await rpc("mrtfacts_match_skill", { p_client_key: clientKey });
    const n = typeof value === "number" ? value : Number(value);
    return value === null || value === undefined || !Number.isFinite(n) ? null : Math.min(1, Math.max(0, n));
  } catch {
    return null;
  }
}
