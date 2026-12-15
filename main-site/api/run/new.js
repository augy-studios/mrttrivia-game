// POST /api/run/new  { client_key } -> { run_id, question_count }
// Starts a game. Questions come one at a time from /api/question/new.
//
// Ranked online matches (js/host.js) use two more shapes of the same call:
//
//   { client_key, race: true } -> { run_id, question_count, race_id }
//     The host opens a match: an ordinary run, plus the id its guests join by.
//   { client_key, race_id } -> { run_id, question_count, race_id }
//     A guest takes a run of its own in that match. Its questions are copies
//     of the host's (see question/new.js). Asking again from the same browser
//     gives the same run back (a reload rejoins its own run, takes no second
//     seat), now with where it stands: answered, run_score, finished.
//     _lib/race.js has the join rules.
//
// Solo calls send neither, so they work before migrations/007 is applied.

import { randomInt, randomUUID } from "node:crypto";
import { clientKey, endpoint, HttpError, uuid } from "../_lib/http.js";
import { holdsSeat, planJoin, progressOf } from "../_lib/race.js";
import { QUESTION_COUNT } from "../_lib/game.js";
import { rest, rpc } from "../_lib/supabase.js";

const RACE_RUNS = "id,client_key,question_count,created_at,answered,score,finished";

// A guest's own run in a match, with the host's question count.
async function joinRace(key, value) {
  const raceId = uuid(value, "race_id");

  const rows = (await rest(`mrtfacts_runs?race_id=eq.${raceId}&select=${RACE_RUNS}&order=created_at.asc,id.asc&limit=12`)) ?? [];
  const plan = planJoin(rows, key, Date.now());
  if (plan.existing) {
    return { run_id: plan.existing.id, question_count: plan.existing.question_count, race_id: raceId, ...progressOf(plan.existing) };
  }

  const [run] = await rest("mrtfacts_runs", {
    method: "POST",
    body: { client_key: key, question_count: plan.question_count, race_id: raceId },
    prefer: "return=representation",
  });

  // Two guests can both have passed the check above. Whoever is not among the
  // first MATCH_MAX_PLAYERS now gives the seat back.
  const after = (await rest(`mrtfacts_runs?race_id=eq.${raceId}&select=id&order=created_at.asc,id.asc&limit=12`)) ?? [];
  if (!holdsSeat(after, run.id)) {
    await rest(`mrtfacts_runs?id=eq.${run.id}`, { method: "DELETE" });
    throw new HttpError(409, "match_full", "That match is full.");
  }
  return { run_id: run.id, question_count: run.question_count, race_id: raceId, ...progressOf(run) };
}

export default endpoint("POST", async ({ bot, body }) => {
  const key = clientKey(body.client_key, bot);

  if (body.race_id !== undefined) {
    if (body.race !== undefined || bot) throw new HttpError(400, "bad_race");
    return joinRace(key, body.race_id);
  }
  if (body.race !== undefined && (typeof body.race !== "boolean" || bot)) throw new HttpError(400, "bad_race");
  const raceId = body.race === true ? randomUUID() : null;

  const [run] = await rest("mrtfacts_runs", {
    method: "POST",
    // race_id only goes in for a match, so a solo run works even before
    // migration 007 has been run.
    body: { client_key: key, question_count: QUESTION_COUNT, ...(raceId ? { race_id: raceId } : {}) },
    prefer: "return=representation",
  });

  // Now and then, clear out old rate limit rows and abandoned runs.
  if (randomInt(50) === 0) rpc("mrtfacts_prune", {}).catch((err) => console.warn("prune failed:", err.message));

  return { run_id: run.id, question_count: run.question_count, ...(raceId ? { race_id: raceId } : {}) };
});
