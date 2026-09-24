-- Anti-cheat on submit: two checks a finished run must pass before it goes
-- on the leaderboard. Run after 003. Safe to run again.
--
-- Too fast: 3 or more right answers each given under a second after the
-- question was served. Both times are the database's own clock, and the
-- second includes the round trip, so this is well below reading speed.
-- Wrong answers are not counted: tapping blindly is not cheating.
--
-- Played alongside: the run's answers switch back and forth with those of
-- another game already submitted under the same name more than 4 times. One
-- person answers one question at a time; leaving a game half done, playing
-- another, then coming back is 2 switches.
--
-- Same signature and return type as 003, so "create or replace" is enough
-- and the API does not need redeploying in step. A refused run stays
-- unsubmitted.

create or replace function mrtfacts_submit(p_run_id uuid, p_name text)
returns table (status text, best_score int, rank bigint, total bigint, games int, total_rank bigint)
language plpgsql
volatile
as $$
#variable_conflict use_column
declare
  v_run mrtfacts_runs%rowtype;
  v_best int;
  v_best_at timestamptz;
  v_total bigint;
  v_games int;
  v_fast int;
  v_switches int;
begin
  select * into v_run from mrtfacts_runs where id = p_run_id for update;

  if not found then
    return query select 'not_found'::text, null::int, null::bigint, null::bigint, null::int, null::bigint;
    return;
  end if;
  if not v_run.finished then
    return query select 'unfinished'::text, null::int, null::bigint, null::bigint, null::int, null::bigint;
    return;
  end if;
  if v_run.submitted then
    return query select 'already_submitted'::text, null::int, null::bigint, null::bigint, null::int, null::bigint;
    return;
  end if;
  if v_run.created_at < now() - interval '1 hour' then
    return query select 'expired'::text, null::int, null::bigint, null::bigint, null::int, null::bigint;
    return;
  end if;

  select count(*) into v_fast
  from mrtfacts_questions q
  where q.run_id = p_run_id
    and q.correct
    and q.answered_at - q.created_at < interval '1 second';
  if v_fast >= 3 then
    return query select 'too_fast'::text, null::int, null::bigint, null::bigint, null::int, null::bigint;
    return;
  end if;

  -- One submit per name at a time, so two games played side by side and
  -- submitted together still see each other.
  perform pg_advisory_xact_lock(hashtext('mrtfacts_submit:' || lower(p_name)));

  select count(*) into v_switches
  from (
    select q.run_id, lag(q.run_id) over (order by q.answered_at, q.id) as prev
    from mrtfacts_questions q
    where q.answered_at is not null
      and (
        q.run_id = p_run_id
        or q.run_id in (
          select l.run_id
          from mrtfacts_leaderboard l
          join mrtfacts_runs r on r.id = l.run_id
          where lower(l.name) = lower(p_name)
            and r.created_at < v_run.finished_at
            and r.finished_at > v_run.created_at
        )
      )
  ) a
  where a.prev is not null and (a.run_id = p_run_id) <> (a.prev = p_run_id);
  if v_switches > 4 then
    return query select 'played_alongside'::text, null::int, null::bigint, null::bigint, null::int, null::bigint;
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

  select sum(l.score)::bigint, count(*)::int into v_total, v_games
  from mrtfacts_leaderboard l
  where lower(l.name) = lower(p_name);

  return query
  select
    'ok'::text,
    v_best,
    (
      select count(*) + 1
      from mrtfacts_leaderboard_best b
      where b.score > v_best or (b.score = v_best and b.created_at < v_best_at)
    ),
    v_total,
    v_games,
    (
      select count(*) + 1
      from mrtfacts_leaderboard_total t
      where lower(t.name) <> lower(p_name)
        and (
          t.total > v_total
          or (t.total = v_total and t.games < v_games)
          -- This name's total was only just reached, so an equal one got there first.
          or (t.total = v_total and t.games = v_games)
        )
    );
end;
$$;

revoke all on function mrtfacts_submit(uuid, text) from public, anon, authenticated;
grant execute on function mrtfacts_submit(uuid, text) to service_role;
