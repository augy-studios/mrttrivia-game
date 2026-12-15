# MRT Trivia

A Singapore MRT trivia game about station history: former names, opening
dates, which line came first. Ten questions, four answers each, one tap, and
a fact after every answer. Two public leaderboards, best score and total
points, and the same settings in all three clients, following MRT Station
Guesser.

Live at <https://mrttrivia.uwuapps.org>. Three clients over one API: a PWA, a
Telegram bot and a Discord bot.

## What runs where

| Part | Runs on |
|---|---|
| `main-site/`, the PWA and the game API (`main-site/api/`) | Vercel, root directory `main-site` |
| Database, `mrtfacts_*` tables | The shared uwuapps Supabase project |
| `telegram-bot/` | The Debian 13 VPS, one process |
| `discord-bot/` | The Debian 13 VPS, one process |

**On the VPS: the two bots, one process each, and nothing else.** No cron, no
database, no web server. Each bot keeps its own SQLite file for buttons and
the hourly card tidying, inside its own process. The bots never hold a
Supabase key; they call the API.

**This app depends on MRT Station Guesser's `mrtguessr_stations`** in the
same Supabase project, for station names, codes and lines. Its migrations
must have run first.

## Layout

```
README.md
docs/            the Play together pairing specs and how this app uses them
migrations/      SQL to run in the Supabase SQL editor
scripts/         the Wikidata fetch, the seed, and pre-deploy checks
main-site/       the site Vercel deploys, including api/
telegram-bot/    Telethon bot
discord-bot/     discord.py bot
```

The `uwuapps-*.md`, `update-bar-spec.md`, `telethon-richmessage-retrofit.md`
and `03-station-facts.md` files at the root are the specs this is built to.
Play together, phones joining a game on another screen, is built to
`docs/STUN-p2p-spec.md` and `docs/CFTURN-p2p-spec.md`; `docs/pairing.md` says
what this app does with them.

## Online matches

**Live chat** (parties and online matches, on the host screen and on joined
phones; not the single phone controller mode). Free text up to 140 characters
passes the GFTV word filter (`js/chat-core.js`, the same lists as
links.gftv.asia), plus one tap quick reactions. Chat goes peer to peer over the
game's own connection, relayed by the host, and is never sent to or stored on a
server; it is gone when the game ends. The host cleans every message, limits
each player to 3 messages per 5 seconds ("Slow down a little.") and takes names
from its own player list. Players can mute someone (this device only, this
session), turn chat off for every uwu game on the device (Settings, or "Turn
chat off" in the panel), and the host can remove a player with the Remove
button beside their name; a removed device is refused for the rest of the
session and sees "The host removed you from the game." Messages are drawn as
plain text.

Kicks also use a hidden random per-browser id (`js/player-id.js`) so a reload
doesn't get round them; the id isn't the leaderboard key and never leaves the
game connection. The host keeps removed ids in session storage, so a reload
that reopens the same code still refuses them.

**Find a match** (Play together, beside the party option) pairs a player with
strangers who are searching too, then plays a party quiz over the same
peer to peer pairing as a hosted party (STUN, with the Cloudflare TURN relay
as fallback). Controller mode is for your own phone and has no matchmaking.

- A reload brings the match back, and a ranked match stays ranked. The tab
  remembers it for 15 minutes (session storage). The host reopens the same
  code, with a note saying so; nobody is searched for again. It also keeps the
  match's `race_id`, its own run id and the party scores, and carries straight
  on with the same ranked run: no new run, no new race. It asks that run for
  its question (the unanswered one, with the time it had left, or the next
  one if it had answered), takes its own score from the server, and shows the
  final standings if the run was already over. If the run has expired or the
  server no longer has it, the match comes back as an "Unranked" lobby and
  says why. A guest on `/join` rejoins the same code, retrying every 2 s for
  20 s while the host reloads too, and asks for the match again with the
  same `race_id`: the server hands back this browser's own run (same
  `client_key`, so no second seat and no duplicate) with how many questions
  it has answered, which stay as recorded, and play carries on from the
  current question. An answer more than 22 s after its question was served is
  still a miss. Leaving, being removed, or a failed rejoin forgets the match.
  A manual party in progress still comes back as a lobby.
- The player picks a match size, 2 to 8 including themselves (a party seats
  eight; the host's screen plays as one of them). Only players who picked the
  same size are matched.
- `POST /api/match` (`main-site/api/match.js`, client `main-site/js/matchmaking.js`)
  keeps one queue shared by every uwugames app. A search polls about every
  two seconds.
- Skill first, then anyone: the match window starts at 0.1 of a 0 to 1
  percentile and widens, and after 30 seconds anyone matches. Skill comes from
  the server only: `mrtfacts_match_skill(client_key)` (via
  `main-site/api/_lib/skill.js`) is where the mean of this browser's best three
  leaderboard games stands among every player's. No games is unrated, and so is
  a database without the function yet.
- The longest waiting player hosts, and their options apply; the others see
  them on the "Match found" screen. The host starts when everyone is in, or
  after 30 seconds with at least two.
- Online matches are ranked. The host opens a ranked run (`race: true`), and
  every phone takes a run of its own in it (`race_id`; up to 8 players in all,
  10 minutes to join, a seat lost in a tie is given back). A phone's questions
  are copies of the host's, in the host's order, so everyone answers the same
  ten; each player's own tap is answered on the server from its own device (its
  own clock and `client_key`), a question left unanswered is recorded as a miss
  when the host reveals it, and each player adds its own finished run to the
  leaderboard through the usual submit and its anti-cheat. The standings on
  the host screen are the host's own display and can differ a little from the
  server scores. If the ranked run cannot be opened (migration 007 not applied)
  the match is played unranked and labelled "Unranked". Manual parties stay
  off the leaderboard.
- Migrations: `005_uwugames_matchmaking.sql` (shared queue, already applied to
  the live database) and `006_mrtfacts_match_skill.sql` (this game's skill;
  run it after 005) and `007_mrtfacts_match_ranked.sql` (ranked matches; run
  it before deploying this version).
- Manual step: add a Vercel Firewall rule for `/api/match`, keyed by IP, 120
  requests per 60 seconds, action Deny.

## First setup

1. Check MRT Station Guesser's migrations have run (`mrtguessr_stations`
   has 184 rows).
2. Run every file in `migrations/`, in order, in the Supabase SQL editor.
   `002` loads the facts; `python scripts/seed_supabase.py` does the same if
   you would rather not paste it.
3. On the Vercel project, add `BOT_API_TOKEN`: a long random string, for
   example from `openssl rand -hex 32`. `SUPABASE_URL` and
   `SUPABASE_SERVICE_KEY` are already there.
4. For Play together's relay fallback, link `CF_TURN_KEY_ID` and
   `CF_TURN_API_TOKEN` to the Vercel project (team-level shared variables,
   already set), and add the Firewall rate limit on `/api/turn` described in
   `main-site/api/README.md`. Without them pairing works STUN only.
5. Add the domain `mrttrivia.uwuapps.org` to the Vercel project, and deploy
   `main-site`.
6. Set up the Telegram bot: `telegram-bot/setup.md`.
7. Set up the Discord bot: `discord-bot/setup.md`.

## Before every deploy

1. Bump `VERSION` in `main-site/sw.js`. Without it, returning visitors keep
   the previous build and never see the update bar.
2. Run the checks:

```
node scripts/check-sw.mjs
node scripts/check-precache.mjs
node scripts/check-theme.mjs
node scripts/check-turn.mjs
```

## Build status

Following the build order in `03-station-facts.md`:

- [x] 0. Theme and the head template (`main-site/index.html`)
- [x] 1. `fetch_wikidata.py`, run, coverage inspected (`scripts/README.md`)
- [x] 2. Coverage is enough: former names for 103 stations and opening
  dates for all 184, with Land Transport Guru filling the LRT stops. Depth
  is too thin (22) and has no question.
- [x] 3. Schema and seed, facts on top of `mrtguessr_stations`
- [x] 4. Question generation, checked by eye (`scripts/sample-questions.mjs`)
- [x] 5. The endpoints, the Telegram bot, the PWA, the Discord bot

Anti-cheat on leaderboard submits (`main-site/README.md`) is
`migrations/004_mrtfacts_anticheat.sql`. It has been tested in a local
Postgres (PGlite), not yet run on the live project.
