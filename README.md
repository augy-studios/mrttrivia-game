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
