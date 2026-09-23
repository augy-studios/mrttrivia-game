// Run rules, scoring, and the shapes the endpoints reply with. answer_index
// appears only in answerView, which is sent after the question is answered.

import { HttpError } from "./http.js";
import { rest } from "./supabase.js";

export const QUESTION_COUNT = 10;
export const RUN_TTL_MS = 60 * 60_000;

// A right answer is 100, plus up to 50 for speed: all of it inside 5
// seconds of the question being served, none of it after 20.
export const BASE_POINTS = 100;
export const SPEED_BONUS = 50;
const FULL_BONUS_S = 5;
const NO_BONUS_S = 20;

export function pointsFor(correct, askedAt, now = Date.now()) {
  if (!correct) return 0;
  const seconds = Math.max(0, (now - Date.parse(askedAt)) / 1000);
  const share = Math.min(1, Math.max(0, (NO_BONUS_S - seconds) / (NO_BONUS_S - FULL_BONUS_S)));
  return BASE_POINTS + Math.round(SPEED_BONUS * share);
}

const RUN_FIELDS = "id,client_key,question_count,answered,correct,score,finished,created_at";

// A run is only visible to the key that started it.
export async function loadRun(runId, key) {
  const [run] = (await rest(`mrtfacts_runs?id=eq.${runId}&select=${RUN_FIELDS}`)) ?? [];
  if (!run || run.client_key !== key) throw new HttpError(404, "run_not_found", "That game does not exist.");
  return run;
}

export function assertPlayable(run) {
  if (run.finished) throw new HttpError(409, "run_over", "That game is over.");
  if (Date.parse(run.created_at) < Date.now() - RUN_TTL_MS) {
    throw new HttpError(410, "run_expired", "That game is more than an hour old.");
  }
}

export function questionView(q, run) {
  return {
    question_id: q.id,
    prompt: q.prompt,
    options: q.options,
    index: q.position,
    total: run.question_count,
    run_score: run.score,
    run_correct: run.correct,
  };
}

export function answerView(q, run) {
  return {
    question_id: q.id,
    correct: q.correct,
    answer_index: q.answer_index,
    chosen_index: q.chosen_index,
    points: q.points,
    run_score: run.score,
    run_correct: run.correct,
    index: q.position,
    total: run.question_count,
    finished: run.finished,
    fact: q.fact,
  };
}
