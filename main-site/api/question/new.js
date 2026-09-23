// POST /api/question/new  { run_id, client_key }
//   -> { question_id, prompt, options, index, total, run_score, run_correct }
// The run's next question. While one is unanswered, that same one comes
// back, so a reload resumes rather than skipping it. Never carries the answer.

import { randomInt } from "node:crypto";
import { clientKey, endpoint, HttpError, rateLimit, uuid } from "../_lib/http.js";
import { loadFacts } from "../_lib/facts.js";
import { assertPlayable, loadRun, questionView } from "../_lib/game.js";
import { generate } from "../_lib/questions.js";
import { rest, rpc } from "../_lib/supabase.js";

const QUESTION_FIELDS = "id,prompt,options,position,answered,subject,template";

const REFUSALS = {
  not_found: [404, "run_not_found", "That game does not exist."],
  finished: [409, "run_over", "That game is over."],
  expired: [410, "run_expired", "That game is more than an hour old."],
};

export default endpoint("POST", async ({ req, bot, body }) => {
  await rateLimit(req, bot, "question", 60);
  const key = clientKey(body.client_key, bot);
  const runId = uuid(body.run_id, "run_id");

  const run = await loadRun(runId, key);
  assertPlayable(run);

  const asked = (await rest(`mrtfacts_questions?run_id=eq.${runId}&select=${QUESTION_FIELDS}&order=position.asc`)) ?? [];
  const pending = asked.find((q) => !q.answered);
  if (pending) return questionView(pending, run);

  const q = generate({
    ...(await loadFacts()),
    used: new Set(asked.map((a) => a.subject)),
    asked: asked.map((a) => a.template),
    rng: randomInt,
  });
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
