-- Ranked online matches: every player of a match plays a run of their own,
-- tied together by race_id. Run after 006. Safe to run again.
--
-- Run it before deploying the site version that opens ranked matches:
-- /api/run/new writes race_id when a host opens or a guest joins one. Until
-- then an online match is played unranked (nothing is scored), and solo
-- games, which never send a race_id, are not affected.
--
-- race_id ties the runs of one match together. The host's run is the first
-- row with it and serves each question; every other row in the match is a
-- guest's own run (their own client_key) whose questions are copies of the
-- host's, so everyone answers the same ten. Everything else about a match
-- run (answers, scoring, submit, the anti-cheat in 004) is as for a solo run.
-- Runs outside a match have no race_id.
--
-- mrtfacts_prune is unchanged: it deletes unsubmitted runs more than two days
-- old, and a match can only be joined for ten minutes after its host's run.
-- RLS stays on with no policies and the functions stay service role only,
-- as in 001; a new column needs no new grants.

alter table mrtfacts_runs add column if not exists race_id uuid;

-- Only match runs, which are few: looking one up by its match.
create index if not exists mrtfacts_runs_race
  on mrtfacts_runs (race_id)
  where race_id is not null;

-- Same signature and return type as 001, so "create or replace" is enough.
-- One addition: in a match run, an answer more than 22 seconds after the
-- question was served is recorded as a miss. The party clock is 20 seconds,
-- so an honest player is never late; this stops a player waiting for the
-- host's reveal and then answering for the base points.
create or replace function mrtfacts_record_answer(
  p_question_id uuid, p_client_key text, p_chosen smallint, p_correct boolean, p_points int
)
returns table (status text, run_score int, run_correct smallint, answered smallint, question_count smallint, finished boolean)
language plpgsql
volatile
as $$
#variable_conflict use_column
declare
  v_q mrtfacts_questions%rowtype;
  v_run mrtfacts_runs%rowtype;
  v_correct boolean := p_correct;
  v_points int := p_points;
begin
  select * into v_q from mrtfacts_questions where id = p_question_id;
  if not found then
    return query select 'not_found'::text, null::int, null::smallint, null::smallint, null::smallint, null::boolean;
    return;
  end if;

  select * into v_run from mrtfacts_runs where id = v_q.run_id for update;
  if v_run.client_key is distinct from p_client_key then
    return query select 'not_found'::text, null::int, null::smallint, null::smallint, null::smallint, null::boolean;
    return;
  end if;

  -- Read again under the run's lock: the first read may have lost a race.
  select * into v_q from mrtfacts_questions where id = p_question_id;
  if v_q.answered then
    return query select 'already_answered'::text, v_run.score, v_run.correct, v_run.answered, v_run.question_count, v_run.finished;
    return;
  end if;
  if v_run.created_at < now() - interval '1 hour' then
    return query select 'expired'::text, null::int, null::smallint, null::smallint, null::smallint, null::boolean;
    return;
  end if;

  if v_run.race_id is not null and v_q.created_at < now() - interval '22 seconds' then
    v_correct := false;
    v_points := 0;
  end if;

  update mrtfacts_questions set
    answered = true, correct = v_correct, chosen_index = p_chosen, points = v_points, answered_at = now()
  where id = p_question_id;

  update mrtfacts_runs r set
    answered = r.answered + 1,
    correct = r.correct + (case when v_correct then 1 else 0 end),
    score = r.score + v_points,
    finished = r.answered + 1 >= r.question_count,
    finished_at = case when r.answered + 1 >= r.question_count then now() else null end
  where r.id = v_run.id
  returning * into v_run;

  return query select 'ok'::text, v_run.score, v_run.correct, v_run.answered, v_run.question_count, v_run.finished;
end;
$$;

revoke all on function mrtfacts_record_answer(uuid, text, smallint, boolean, int) from public, anon, authenticated;
grant execute on function mrtfacts_record_answer(uuid, text, smallint, boolean, int) to service_role;
