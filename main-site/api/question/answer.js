// POST /api/question/answer  { question_id, client_key, index }
//   -> { correct, answer_index, chosen_index, points, run_score, run_correct,
//        index, total, finished, fact }
// Checks the chosen option against the stored answer. { skip: true } instead
// of an index records a miss (no points, nothing chosen) and returns the same
// reply: a ranked online match uses it for a question the clock ran out on. Answering an already
// answered question returns what was recorded, so a retried request after a
// dropped connection gets the same result rather than an error.

import { clientKey, endpoint, HttpError, uuid } from "../_lib/http.js";
import { answerView, loadRun, pointsFor } from "../_lib/game.js";
import { rest, rpc } from "../_lib/supabase.js";

const FIELDS = "id,run_id,options,answer_index,answered,correct,chosen_index,points,fact,position,created_at";

async function recorded(id, key) {
  const [q] = await rest(`mrtfacts_questions?id=eq.${id}&select=${FIELDS}`);
  return answerView(q, await loadRun(q.run_id, key));
}

export default endpoint("POST", async ({ bot, body }) => {
  const key = clientKey(body.client_key, bot);
  const id = uuid(body.question_id, "question_id");

  const [q] = (await rest(`mrtfacts_questions?id=eq.${id}&select=${FIELDS},run:mrtfacts_runs(client_key)`)) ?? [];
  if (!q || q.run?.client_key !== key) throw new HttpError(404, "question_not_found", "That question does not exist.");
  if (q.answered) return recorded(id, key);

  const skip = body.skip === true;
  const index = skip ? null : Number(body.index);
  if (!skip && (!Number.isInteger(index) || index < 0 || index >= q.options.length)) {
    throw new HttpError(400, "bad_index", "Pick one of the options.");
  }

  const correct = !skip && index === q.answer_index;
  const points = pointsFor(correct, q.created_at);

  const [row] =
    (await rpc("mrtfacts_record_answer", {
      p_question_id: id,
      p_client_key: key,
      p_chosen: index,
      p_correct: correct,
      p_points: points,
    })) ?? [];

  if (row?.status === "already_answered") return recorded(id, key);
  if (row?.status === "expired") throw new HttpError(410, "run_expired", "That game is more than an hour old.");
  if (row?.status !== "ok") throw new HttpError(404, "question_not_found", "That question does not exist.");

  return answerView(
    { ...q, correct, chosen_index: index, points },
    { score: row.run_score, correct: row.run_correct, question_count: row.question_count, finished: row.finished }
  );
});
