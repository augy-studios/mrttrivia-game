// POST /api/question/new  { run_id, client_key }
//   -> { question_id, prompt, options, index, total, run_score, run_correct }
//   { run_id, client_key, race_id }: a guest in a ranked online match gets a
//   copy of the host's question at its own next position (the host's run
//   serves it first), so everyone answers the same ten, each in its own run
//   with its own clock. 409 not_ready if the host has not served it yet.
// The run's next question. While one is unanswered, that same one comes
// back, so a reload resumes rather than skipping it. Never carries the answer.

import { randomInt } from "node:crypto";
import { clientKey, endpoint, HttpError, uuid } from "../_lib/http.js";
import { loadFacts } from "../_lib/facts.js";
import { assertPlayable, loadRun, questionView } from "../_lib/game.js";
import { generate } from "../_lib/questions.js";
import { rest, rpc } from "../_lib/supabase.js";
import { MATCH_MAX_PLAYERS } from "../_lib/race.js";

const QUESTION_FIELDS = "id,prompt,options,position,answered,subject,template";

const REFUSALS = {
  not_found: [404, "run_not_found", "That game does not exist."],
  finished: [409, "run_over", "That game is over."],
  expired: [410, "run_expired", "That game is more than an hour old."],
};

// The host's question at `position`, for a guest's run in that match.
async function hostQuestion(runId, raceId, position) {
  const rows = (await rest(`mrtfacts_runs?race_id=eq.${raceId}&select=id&order=created_at.asc,id.asc&limit=${MATCH_MAX_PLAYERS + 4}`)) ?? [];
  const at = rows.findIndex((r) => r.id === runId);
  if (at < 0) throw new HttpError(404, "run_not_found", "That game is not in that match.");
  // The host's own run asks the usual way; only guests copy it.
  if (at === 0) throw new HttpError(400, "bad_race_id", "The host's run is not a guest's.");
  const [copy] =
    (await rest(
      `mrtfacts_questions?run_id=eq.${rows[0].id}&position=eq.${position}&select=template,subject,prompt,options,answer_index,fact`
    )) ?? [];
  if (!copy) throw new HttpError(409, "not_ready", "The host has not asked that question yet.");
  return copy;
}

export default endpoint("POST", async ({ bot, body }) => {
  const key = clientKey(body.client_key, bot);
  const runId = uuid(body.run_id, "run_id");

  const run = await loadRun(runId, key);
  assertPlayable(run);

  const asked = (await rest(`mrtfacts_questions?run_id=eq.${runId}&select=${QUESTION_FIELDS}&order=position.asc`)) ?? [];
  const pending = asked.find((q) => !q.answered);
  if (pending) return questionView(pending, run);

  if (body.race_id !== undefined && asked.length >= run.question_count) throw new HttpError(409, "run_over", "That game is over.");
  const q = body.race_id === undefined ? generate({
    ...(await loadFacts()),
    used: new Set(asked.map((a) => a.subject)),
    asked: asked.map((a) => a.template),
    rng: randomInt,
  }) : await hostQuestion(runId, uuid(body.race_id, "race_id"), asked.length + 1);
  if (!q) throw new HttpError(503, "no_questions", "No question could be made. Try again later.");

  const [row] =
    (await rpc("mrtfacts_add_question", {
      p_run_id: runId,
      p_client_key: key,
      p_template: q.template,
      p_subject: q.subject,
      p_prompt: q.prompt,
      p_options: q.options,
      p_answer_index: q.answer_index,
      p_fact: q.fact,
    })) ?? [];

  if (row?.status === "ok") {
    return questionView({ id: row.question_id, prompt: q.prompt, options: q.options, position: row.question_position }, run);
  }
  // Another request added one first; that is the one to answer.
  if (row?.status === "pending") {
    const [other] = await rest(`mrtfacts_questions?id=eq.${row.question_id}&select=${QUESTION_FIELDS}`);
    return questionView(other, run);
  }
  const [status, code, message] = REFUSALS[row?.status] ?? [500, "server", "Could not add a question."];
  throw new HttpError(status, code, message);
});
