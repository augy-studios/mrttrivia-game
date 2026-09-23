-- MRT Trivia schema, in the shared uwuapps Supabase project.
-- Paste into the Supabase SQL editor and run, then 002 (or the seed script).
-- Safe to run again: everything is "if not exists" or "or replace".
--
-- Needs mrtguessr_stations, from MRT Station Guesser. Names, codes and lines
-- are read from there rather than copied; this app adds only the facts.
--
-- Access model: only the Vercel functions and the seed script touch these
-- tables, with the service role key. There is no Supabase Auth and no
-- uwu_users here. RLS is on with no policies, so an anon key reads nothing.

-- Facts per station, from Wikidata with Wikipedia infoboxes filling gaps
-- (scripts/fetch_wikidata.py). Every fact column is nullable: the question
-- generator skips a station for any template whose field is empty.
create table if not exists mrtfacts_stations (
  station_id bigint primary key references mrtguessr_stations(id) on delete cascade,
  opened_date date,
  depth_m numeric,                  -- seeded where known; no template uses it
  former_names text[] not null default '{}',
  structure text check (structure in ('underground', 'elevated', 'at-grade')),
  wikipedia text,
  wikidata text
);

-- Line opening dates, for "which line opened first".
create table if not exists mrtfacts_lines (
  code text primary key,            -- as in mrtguessr_stations.lines
  name text not null,
  opened_date date
);

-- What the question generator reads: one row per station with facts.
create or replace view mrtfacts_station_facts
with (security_invoker = true) as
select
  s.id, s.name_en, s.name_zh, s.codes, s.lines,
  f.opened_date, f.depth_m, f.former_names, f.structure
from mrtguessr_stations s
join mrtfacts_stations f on f.station_id = s.id;

-- One run is one game: a fixed number of questions, scored together and
-- submitted to the leaderboard once at the end.
create table if not exists mrtfacts_runs (
  id uuid primary key default gen_random_uuid(),
  client_key text,
  question_count smallint not null default 10,
  answered smallint not null default 0,
  score int not null default 0,
  finished boolean not null default false,
  submitted boolean not null default false,
  created_at timestamptz not null default now(),
  -- Beyond the spec's columns.
  correct smallint not null default 0,
  finished_at timestamptz
);

create index if not exists mrtfacts_runs_created on mrtfacts_runs (created_at);

-- answer_index never leaves the server before the question is answered.
create table if not exists mrtfacts_questions (
  id uuid primary key default gen_random_uuid(),
  run_id uuid references mrtfacts_runs(id) on delete cascade,
  template text not null,
  prompt text not null,
  options text[] not null,
  answer_index smallint not null,
  answered boolean not null default false,
  correct boolean,
  created_at timestamptz not null default now(),
  -- Beyond the spec's columns. position is 1-based within the run; subject
  -- stops one station or line pair coming up twice in a run; fact is the
  -- sentence shown after answering.
  position smallint not null,
  subject text not null,
  fact text not null,
  chosen_index smallint,
  points int not null default 0,
  answered_at timestamptz,
  unique (run_id, position)
);

create table if not exists mrtfacts_leaderboard (
  id bigserial primary key,
  name text not null,
  score int not null,
  run_id uuid not null unique references mrtfacts_runs(id),
  created_at timestamptz not null default now()
);

create index if not exists mrtfacts_lb_best
  on mrtfacts_leaderboard (lower(name), score desc);

-- Each name's best score. The earliest of an equal top score wins, and the
-- casing shown is the one attached to that score.
create or replace view mrtfacts_leaderboard_best
with (security_invoker = true) as
select distinct on (lower(name)) name, score, created_at
from mrtfacts_leaderboard
order by lower(name), score desc, created_at asc;

-- Fixed window counters for rate limiting by IP. There are no accounts to
-- limit against, and Vercel functions share no memory.
create table if not exists mrtfacts_rate_limits (
  bucket text primary key,
  window_start timestamptz not null,
  hits int not null
);

alter table mrtfacts_stations enable row level security;
alter table mrtfacts_lines enable row level security;
alter table mrtfacts_runs enable row level security;
alter table mrtfacts_questions enable row level security;
alter table mrtfacts_leaderboard enable row level security;
alter table mrtfacts_rate_limits enable row level security;

-- True while the bucket is under its limit. One statement, so concurrent
-- hits cannot both read the old count.
create or replace function mrtfacts_hit(p_bucket text, p_window_seconds int, p_max int)
returns boolean
language sql
volatile
as $$
  insert into mrtfacts_rate_limits as r (bucket, window_start, hits)
  values (p_bucket, now(), 1)
  on conflict (bucket) do update set
    window_start = case
      when r.window_start < now() - make_interval(secs => p_window_seconds) then now()
      else r.window_start end,
    hits = case
      when r.window_start < now() - make_interval(secs => p_window_seconds) then 1
      else r.hits + 1 end
  returning hits <= p_max;
$$;

-- Adds the run's next question, which the API has already generated. Under
-- the run's row lock, so two requests at once cannot both add one: the loser
-- gets 'pending' and the id of the question that won.
create or replace function mrtfacts_add_question(
  p_run_id uuid, p_client_key text, p_template text, p_subject text,
  p_prompt text, p_options text[], p_answer_index smallint, p_fact text
)
returns table (status text, question_id uuid, question_position smallint, created_at timestamptz)
language plpgsql
volatile
as $$
#variable_conflict use_column
declare
  v_run mrtfacts_runs%rowtype;
  v_pending mrtfacts_questions%rowtype;
  v_count int;
  v_id uuid;
  v_at timestamptz;
begin
  select * into v_run from mrtfacts_runs where id = p_run_id for update;
  if not found or v_run.client_key is distinct from p_client_key then
    return query select 'not_found'::text, null::uuid, null::smallint, null::timestamptz;
    return;
  end if;
  if v_run.finished then
    return query select 'finished'::text, null::uuid, null::smallint, null::timestamptz;
    return;
  end if;
  if v_run.created_at < now() - interval '1 hour' then
    return query select 'expired'::text, null::uuid, null::smallint, null::timestamptz;
    return;
  end if;

  select * into v_pending from mrtfacts_questions q where q.run_id = p_run_id and not q.answered limit 1;
  if found then
    return query select 'pending'::text, v_pending.id, v_pending.position, v_pending.created_at;
    return;
  end if;

  select count(*) into v_count from mrtfacts_questions q where q.run_id = p_run_id;
  if v_count >= v_run.question_count then
    return query select 'finished'::text, null::uuid, null::smallint, null::timestamptz;
    return;
  end if;

  insert into mrtfacts_questions (run_id, template, subject, prompt, options, answer_index, fact, position)
  values (p_run_id, p_template, p_subject, p_prompt, p_options, p_answer_index, p_fact, v_count + 1)
  returning id, mrtfacts_questions.created_at into v_id, v_at;

  return query select 'ok'::text, v_id, (v_count + 1)::smallint, v_at;
end;
$$;

-- Records an answer the API has already checked and scored. Conditional on
-- the question still being open, so a double tap scores once.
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

  update mrtfacts_questions set
    answered = true, correct = p_correct, chosen_index = p_chosen, points = p_points, answered_at = now()
  where id = p_question_id;

  update mrtfacts_runs r set
    answered = r.answered + 1,
    correct = r.correct + (case when p_correct then 1 else 0 end),
    score = r.score + p_points,
    finished = r.answered + 1 >= r.question_count,
    finished_at = case when r.answered + 1 >= r.question_count then now() else null end
  where r.id = v_run.id
  returning * into v_run;

  return query select 'ok'::text, v_run.score, v_run.correct, v_run.answered, v_run.question_count, v_run.finished;
end;
$$;

-- Submits a finished run under a name the API has already validated. The
-- score is read from the run, never taken from the caller.
create or replace function mrtfacts_submit(p_run_id uuid, p_name text)
returns table (status text, best_score int, rank bigint)
language plpgsql
volatile
as $$
#variable_conflict use_column
declare
  v_run mrtfacts_runs%rowtype;
  v_best int;
  v_best_at timestamptz;
begin
  select * into v_run from mrtfacts_runs where id = p_run_id for update;

  if not found then
    return query select 'not_found'::text, null::int, null::bigint;
    return;
  end if;
  if not v_run.finished then
    return query select 'unfinished'::text, null::int, null::bigint;
    return;
  end if;
  if v_run.submitted then
    return query select 'already_submitted'::text, null::int, null::bigint;
    return;
  end if;
  if v_run.created_at < now() - interval '1 hour' then
    return query select 'expired'::text, null::int, null::bigint;
    return;
  end if;

  update mrtfacts_runs set submitted = true where id = p_run_id;
  insert into mrtfacts_leaderboard (name, score, run_id)
  values (p_name, v_run.score, p_run_id);

  select l.score, l.created_at into v_best, v_best_at
  from mrtfacts_leaderboard l
  where lower(l.name) = lower(p_name)
  order by l.score desc, l.created_at asc
  limit 1;

  return query
  select 'ok'::text, v_best, (
    select count(*) + 1
    from mrtfacts_leaderboard_best b
    where b.score > v_best or (b.score = v_best and b.created_at < v_best_at)
  );
end;
$$;

-- Housekeeping, called now and then by /api/run/new. Old counters, and runs
-- nobody submitted that are past any use; their questions go with them.
create or replace function mrtfacts_prune()
returns void
language sql
volatile
as $$
  delete from mrtfacts_rate_limits where window_start < now() - interval '1 day';
  delete from mrtfacts_runs r
  where r.created_at < now() - interval '2 days'
    and not r.submitted
    and not exists (select 1 from mrtfacts_leaderboard l where l.run_id = r.id);
$$;

-- Service role only.
revoke all on function mrtfacts_hit(text, int, int) from public, anon, authenticated;
revoke all on function mrtfacts_add_question(uuid, text, text, text, text, text[], smallint, text) from public, anon, authenticated;
revoke all on function mrtfacts_record_answer(uuid, text, smallint, boolean, int) from public, anon, authenticated;
revoke all on function mrtfacts_submit(uuid, text) from public, anon, authenticated;
revoke all on function mrtfacts_prune() from public, anon, authenticated;
grant execute on function mrtfacts_hit(text, int, int) to service_role;
grant execute on function mrtfacts_add_question(uuid, text, text, text, text, text[], smallint, text) to service_role;
grant execute on function mrtfacts_record_answer(uuid, text, smallint, boolean, int) to service_role;
grant execute on function mrtfacts_submit(uuid, text) to service_role;
grant execute on function mrtfacts_prune() to service_role;
