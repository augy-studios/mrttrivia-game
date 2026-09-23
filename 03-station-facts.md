# Claude Code Prompt — Station Facts

## Read first, before writing any code

Do these two things before creating a single file. Do not scaffold, do not write
markup, do not write CSS until both are done.

**1. Read `uwuapps-theme.md`.** It defines the theme for this project: the
two-axis theming architecture (colour theme plus light and dark mode), the WCAG
AA contrast requirements, and the time-based mode switching with
boundary-crossing timers. Apply it throughout. Do not invent a visual style, and
do not approximate the theme from memory.

If `uwuapps-theme.md` is not in this repo, look in the sibling uwuapps project
directories. If it cannot be found, stop and ask. Do not proceed with a guess.

**2. Author the repo root `index.html` first, and treat its `<head>` block as the
template for every other HTML file in this repo.** Every subsequent page copies
that head structure exactly, changing only the title, description, and
page-specific tags. Do not write a fresh head block per page, and do not
restructure the head once it is set.

Both steps gate everything else. The full theming detail is in the "Theming and
HTML structure" section below.

## What to build

A Singapore MRT trivia game about station history and characteristics: opening
dates, depth, previous names, which line came first. Multiple choice, four
options, one tap.

Ships as three clients over one shared API: a PWA, a Telegram bot, and a
Discord bot.

**Design rule: there must be nothing to learn before playing.** A question and
four buttons. No rules screen.

## Question templates

- "Which of these stations opened first?"
- "Bras Basah station was previously called what?" (Museum)
- "Which station is the deepest on the network?"
- "Esplanade station opened in which year?" (2010)
- "Which line opened first, the North East Line or the Circle Line?"

The previous-names material is the most interesting and least known. Esplanade
was Convention Centre, Bras Basah was Museum, and there are a number of
others. Prioritise those questions.

## Data

Two sources, both one-time.

**Station list** — `https://github.com/cheeaun/sgraildata`, the `/data`
folder. Roughly 170 stations with codes, English names, Chinese names, Tamil
names, and coordinates.

**Facts** — Wikidata, via SPARQL against the Wikidata Query Service. Query for
Singapore MRT stations and retrieve inception date, depth, and any former
names. Wikipedia infoboxes carry the same fields if SPARQL coverage turns out
patchy, but try Wikidata first since it is already structured.

Write an enrichment script that runs once, joins the two sources on station
name, and writes the result to Supabase. Do not query Wikidata at runtime.

Expect incomplete coverage. Not every station will have depth or a former
name. Generate questions only from fields that are actually populated, and
make the question generator skip stations with missing data rather than
producing a question with a null answer.

Interchange stations appear under multiple codes. Deduplicate by English name.

## Supabase schema

All tables prefixed `mrtfacts_`.

These tables live in the existing shared uwuapps Supabase project, alongside the
tables for every other uwuapps app. Do not create a new Supabase project.

Before writing the seed script, check whether that project already holds MRT
station data from an earlier app (SG MRT Alerts, MRT Info PWA, or similar). If a
usable stations table exists, read from it instead of creating a second copy. If
it exists but lacks Chinese or Tamil names, write the seed as an enrichment pass
on that table rather than a fresh load. Stop and ask if this is ambiguous.

```sql
create table mrtfacts_stations (
  id bigserial primary key,
  name_en text not null unique,
  name_zh text,
  codes text[] not null,
  lines text[] not null,
  lat double precision,
  lon double precision,
  opened_date date,
  depth_m numeric,
  former_names text[],
  structure text                  -- underground | elevated | at-grade
);

create table mrtfacts_questions (
  id uuid primary key default gen_random_uuid(),
  run_id uuid references mrtfacts_runs(id),
  template text not null,
  prompt text not null,
  options text[] not null,
  answer_index smallint not null,
  answered boolean not null default false,
  correct boolean,
  created_at timestamptz not null default now()
);

create table mrtfacts_runs (
  id uuid primary key default gen_random_uuid(),
  client_key text,
  question_count smallint not null default 10,
  answered smallint not null default 0,
  score int not null default 0,
  finished boolean not null default false,
  submitted boolean not null default false,
  created_at timestamptz not null default now()
);

create table mrtfacts_leaderboard (
  id bigserial primary key,
  name text not null,
  score int not null,
  run_id uuid not null unique references mrtfacts_runs(id),
  created_at timestamptz not null default now()
);

create index mrtfacts_lb_best
  on mrtfacts_leaderboard (lower(name), score desc);
```

A run is one game: a fixed set of questions, scored together, submitted to the
leaderboard once at the end. Questions belong to a run, not to a user.

## No accounts

There is no login anywhere in this app. Do not create a users table, do not use
`uwu_users` or `uwu_sessions`, and do not use Supabase Auth.

`client_key` is an opaque random id the client generates once and keeps in local
storage. It exists only so a request can be tied back to its own in-progress
game. It is not an identity, it grants nothing, and it is never displayed. Bots
put their platform user id in the same field.

Because there are no accounts, there is no currency, no cosmetics, and no
cross-session progression. Do not build them.

## Leaderboard

Public and readable by anyone, with no login to view it.

When a player finishes a game they may optionally submit a display name. A name
can be submitted any number of times across different games, but the public
board shows only that name's highest score.

```sql
select distinct on (lower(name)) name, score, created_at
from mrtfacts_leaderboard
order by lower(name), score desc, created_at asc;
```

The `created_at asc` tiebreak means the earliest of an equal top score wins.

Names are grouped case-insensitively, so `Augy` and `augy` are one entry.
Display the casing attached to the best score.

Two different people can pick the same name and will share an entry. That is
unavoidable without accounts and is not a bug. Put a one-line note near the
submit field so nobody is surprised when their entry seems to change.

**Score is never accepted from the client.** The submit endpoint takes a game id
and a name, and reads the score the server already computed for that game.
Reject the submission if the game is unfinished, already submitted, or older
than one hour. The unique constraint on the game id enforces one submission per
completed game.

Name validation, all server-side:

- Trim, collapse internal whitespace, cap at 20 characters
- Allow letters (including CJK), digits, spaces, hyphens and underscores
- Profanity filter covering English and Chinese
- Reject empty names after trimming

Rate limit submissions by IP, since there is no account to limit against.


Nullable fact columns are expected and correct. The question generator filters
on them.

## Critical security requirement

**`answer_index` must never be sent to the client.** Generate the question
server-side, store the answer in Supabase, return only the prompt and the four
options. Validate the submitted index in the API.

## Sourcing note

Facts themselves are not copyrightable, but phrasing is. Generate question
text from the structured fields rather than copying sentences from Wikipedia
or any enthusiast site. Include a short attribution line in the app crediting
Wikidata and the sgraildata repo.

## API

Vercel serverless functions. This is the only place question generation and
answer checking exist.

```
POST /api/run/new             → { run_id, question_count }
POST /api/question/new        → { question_id, prompt, options, index, total }
POST /api/question/answer     → { correct, answer_index, points, run_score, finished, fact }
POST /api/leaderboard/submit  → { run_id, name } → { rank, best_score }
GET  /api/leaderboard         → { entries: [{ name, score }] }
```

`GET /api/leaderboard` is public and unauthenticated. Cache it briefly.

The `fact` field on the answer response is a short generated sentence
explaining the correct answer. This is what makes a trivia game feel worth
playing rather than just scoring.

Bots authenticate with a shared bearer token from an environment variable.
The PWA calls the endpoints without one and is rate-limited by IP.

## Environment variables

These already exist on the Vercel project. Use these exact names. Do not invent
new ones for Supabase or LTA, and do not rename them.

```
SUPABASE_URL
SUPABASE_SERVICE_KEY
LTA_ACCOUNT_KEY
```

`SUPABASE_SERVICE_KEY` is the service role key and bypasses row level security.
It is server-side only. It may appear in Vercel serverless functions and in the
seed script, and nowhere else. Never send it to the browser, never inline it into
client JavaScript, and never give it a client-exposed prefix.

`LTA_ACCOUNT_KEY` is not needed by this app. Do not add features that use it.

The one new variable this repo introduces:

```
BOT_API_TOKEN
```

A shared secret the bots send as `Authorization: Bearer <token>` when calling the
API. Set it on Vercel and in each bot's own env. The bots never talk to Supabase
directly and never hold a Supabase key. All bot state goes through the API.

## Repo layout

```
station-facts/
├── README.md
├── .gitignore
├── main-site/
│   ├── README.md
│   ├── index.html
│   ├── api/
│   │   └── README.md
│   └── data/            # vendored sgraildata snapshot
├── telegram-bot/
│   ├── README.md
│   ├── setup.md
│   └── .gitignore
├── discord-bot/
│   ├── README.md
│   └── .gitignore
└── scripts/
    ├── fetch_wikidata.py
    └── seed_supabase.py
```

Vercel's root directory is set to `main-site`, which is why `api` sits inside
it. Every directory including the project root gets a README.

## Bot conventions

**Telegram** — Telethon. Has a `start` command that lists all commands and
gives bot info. No `help` command. Include a `setup.md` covering BotFather
setup: about text, description, and command list.

**Discord** — discord.py with slash commands. Has a `help` command that lists
all commands and gives bot info. No `start` command.

Both use SQLite locally for scheduling and for persisting interaction buttons
across restarts. All game state goes through the API to Supabase.

Never mention the bot's name inside command text.

## Theming and HTML structure

Read `uwuapps-theme.md` before writing any markup or CSS, and apply that theme
throughout. If it is not in this repo, look in the sibling uwuapps project
directories. Stop and ask rather than guessing at the theme if it cannot be
found.

Author the repo root `index.html` first. Its `<head>` block is the canonical
template for this repo: every other HTML file copies that head structure
exactly, changing only the title, description, and page-specific tags. Do not
write a fresh head block per page.

Theme switching follows the uwuFlights pattern: `data-color-theme` and
`data-mode` on the `html` element, seven brand swatches plus light and dark.
Light mode is the default and ignores OS preference. The default brand colour is
`#ccffcc` mint green.

Text and body contrast must meet WCAG AA.

### Visual style

Professional-looking glassmorphism. Glass cards over a flat background.

Backgrounds use static colours derived from the active theme. No gradients, no
orbs, no blobs, no animated background effects of any kind. If the background
needs visual interest, the answer is a different flat colour, not a gradient.

Jua is the font throughout, with no secondary typeface.

No emoji anywhere in the UI. Every icon is an inline SVG, including the ones a
first draft would reach for emoji to fill.

### File splitting

No single-file HTML. Markup, styles, and behaviour go in separate files:

```
index.html
css/style.css
js/app.js
```

Split further by concern as the app grows. Inline `<style>` and `<script>`
blocks are not acceptable except for the theme-flash-prevention snippet in the
head, if the theme doc calls for one.

### Buy Augy a Coffee button

Place it immediately next to the theme switcher button, styled to match it.

- A coffee icon as an inline SVG, no emoji
- Opens `https://donate.stripe.com/28o2akeAr3hv0DK6oo` in a new tab
- `rel="noopener noreferrer"`
- Accessible label, since the button is icon-only

### Delivery

Give every project file separately. Do not produce a zip or any other archive.
Deployment is handled manually.

### Hosting

The site and its serverless functions run on Vercel. The database is the shared
uwuapps Supabase project.

State explicitly in the root README what needs to run on the Debian 13 VPS. For
this repo that is the two bots, one process each, and nothing else. Flag it
clearly if any part of the design would require something more on the VPS, rather
than assuming it is fine to add.

## PWA

Installable, works offline for station data, requires network for questions.

## Code style

Keep comments short. No decorative comment banners or long separator lines.

Deliver files individually. Do not produce a zip.

## Build order

0. Read `uwuapps-theme.md` and author the root `index.html` head block
1. `fetch_wikidata.py` — run it and inspect coverage before anything else
2. If coverage is poor, stop and report back rather than building around gaps
3. `seed_supabase.py` and the schema
4. Question generation, verified by eye
5. The three endpoints, then Telegram bot, then PWA, then Discord bot

Step 1 determines whether this project is viable. If Wikidata only has opening
dates for half the network and depth for a handful of stations, the question
pool may be too thin to sustain a game.
