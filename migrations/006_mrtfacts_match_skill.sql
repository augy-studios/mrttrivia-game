-- Skill for online matches: where a browser's own leaderboard history stands
-- among everyone's, as a percentile from 0 to 1 (1 is best). Run after 005.
-- Safe to run again.
--
-- A player's score is the mean of their best three submitted games; a player
-- with fewer than three counts the games they have. Players are told apart
-- by the client_key of the run behind each leaderboard row, so only games
-- this browser submitted count, and the name it used does not matter. The
-- percentile is the share of players scoring below, with half of the ties
-- (this player included) added, so a lone player is 0.5. No submitted games
-- is null, which the matchmaking queue treats as 0.5.
--
-- Called by the API with the service role only.

create or replace function mrtfacts_match_skill(p_client_key text)
returns real
language sql
stable
as $$
  with ranked as (
    select r.client_key, l.score,
           row_number() over (partition by r.client_key order by l.score desc) as rn
    from mrtfacts_leaderboard l
    join mrtfacts_runs r on r.id = l.run_id
    where r.client_key is not null
  ),
  per_player as (
    select client_key, avg(score)::float8 as s
    from ranked
    where rn <= 3
    group by client_key
  ),
  me as (
    select s from per_player where client_key = p_client_key
  )
  select (
    ((select count(*) from per_player where s < (select s from me))
     + 0.5 * (select count(*) from per_player where s = (select s from me)))
    / (select count(*) from per_player)
  )::real
  where exists (select 1 from me);
$$;

revoke all on function mrtfacts_match_skill(text) from public, anon, authenticated;
grant execute on function mrtfacts_match_skill(text) to service_role;
