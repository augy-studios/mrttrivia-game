// POST /api/leaderboard/submit  { run_id, name }
//   -> { name, rank, best_score, total, games, total_rank }
// rank and best_score are the best-score board; total, games and total_rank
// are the cumulative one. The score is read from the finished run, never
// taken from the request. The anti-cheat checks are in mrtfacts_submit
// (migrations/004); a run they refuse can never go on the board.

import { endpoint, HttpError, uuid } from "../_lib/http.js";
import { cleanName } from "../_lib/names.js";
import { rpc } from "../_lib/supabase.js";

const REFUSALS = {
  not_found: [404, "That game does not exist."],
  unfinished: [409, "Only a finished game can go on the leaderboard."],
  already_submitted: [409, "That game is already on the leaderboard."],
  expired: [410, "That game is more than an hour old."],
  too_fast: [409, "Some answers in that game came in too quickly to have been read, so it cannot go on the leaderboard."],
  played_alongside: [409, "That game was played at the same time as another one under this name, so it cannot go on the leaderboard."],
};

export default endpoint("POST", async ({ body }) => {
  const id = uuid(body.run_id, "run_id");
  const name = cleanName(body.name);

  const [row] = (await rpc("mrtfacts_submit", { p_run_id: id, p_name: name })) ?? [];
  if (row?.status !== "ok") {
    const [status, message] = REFUSALS[row?.status] ?? [500, "Could not submit."];
    throw new HttpError(status, row?.status ?? "server", message);
  }

  return {
    name,
    rank: Number(row.rank),
    best_score: row.best_score,
    total: Number(row.total),
    games: row.games,
    total_rank: Number(row.total_rank),
  };
});
