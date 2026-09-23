# api

Vercel serverless functions. The only place questions are generated and
answers checked; the PWA and both bots call these endpoints and hold no rules
of their own.

**`answer_index` is never sent before a question is answered.** A question
is generated here, stored in `mrtfacts_questions` with its answer, and sent
as the prompt and four options only. The chosen index is checked here.

## Endpoints

All take and return JSON. Game endpoints need `client_key`: a random id the
browser keeps in local storage, or `tg:<user id>` / `dc:<user id>` from a bot.
A run and its questions are only visible to the key that started it.

| Endpoint | Body | Returns |
|---|---|---|
| `POST /api/run/new` | `client_key` | `run_id, question_count` |
| `POST /api/question/new` | `run_id, client_key` | `question_id, prompt, options, index, total, run_score, run_correct` |
| `POST /api/question/answer` | `question_id, client_key, index` | `correct, answer_index, chosen_index, points, run_score, run_correct, index, total, finished, fact` |
| `POST /api/leaderboard/submit` | `run_id, name` | `name, rank, best_score, total, games, total_rank` |
| `POST /api/leaderboard/name` | `name` | `name`, cleaned, or a `400` saying why not |
| `GET /api/leaderboard` | `?board=best` (default) or `?board=total` | `board, entries`, cached 30 s |

`question/new` returns the unanswered question if there is one, so a reload
resumes rather than skips. `question/answer` on an answered question returns
what was recorded, so a retry after a dropped connection gets the same result.
`run_score`, `run_correct`, `chosen_index` and `index` are additions to the
spec's shapes, for the clients' score lines. `leaderboard/name` is an
addition too: it lets a client check a name it wants to remember, such as a
bot's saved leaderboard name.

## Leaderboards

Two boards over the same submissions, one row per name, names compared
case-insensitively:

| Board | Entries | Ranked by |
|---|---|---|
| `best` | `{ rank, name, score }` | the name's single best game; ties to whoever got it first |
| `total` | `{ rank, name, total, games }` | every submitted game added up; ties to fewer games, then whoever got there first |

The best board shows the casing attached to the best score; the total board,
the casing of the name's latest submission. Only submitted games count
towards either, since a game has no name until it is submitted. Submit
returns the name's place on both.

Errors are `{ "error": code, "message"? }` with a matching status: `400` bad
input, `401` bad bot token, `404` no such run or question, `409` game over or
already submitted, `410` more than an hour old, `429` rate limited, `503` no
question could be made.

## Rules

In `_lib/game.js`.

| | |
|---|---|
| Questions per game | 10 |
| Right answer | 100 |
| Speed bonus | +50 within 5 s of the question being served, falling to 0 at 20 s |
| Wrong answer | 0 |
| A game can be played and submitted for | 1 hour |

## Questions

In `_lib/questions.js`, built only from the structured fields in
`mrtfacts_station_facts` and `mrtfacts_lines`; no sentence is copied from a
source. A template that cannot be filled from populated fields is skipped, so
no question has a missing answer.

| Template | Example | Weight | Most per game |
|---|---|---|---|
| `former_name` | Bras Basah station was previously called what? | 30 | 4 |
| `former_station` | Which station was once called Museum? | 20 | 3 |
| `opened_year` | Esplanade station opened in which year? | 18 | 3 |
| `opened_first` | Which of these stations opened first? | 12 | 2 |
| `structure` | Which of these stations is elevated? | 12 | 2 |
| `line_first` | Which of these lines opened first? | 8 | 1 |

No station or line set is asked about twice in a game, and the same template
never comes twice in a row. `former_station` uses only former names that
belong to one station. `structure` leaves out LRT stops, which are all
elevated. `opened_first` picks stations from different years;
`line_first` needs the first line three months ahead of the next, so the
North-South and East-West Lines are never the deciding pair. There is no
depth template: depth is known for 22 stations, some of them the Cross Island
Line's future platforms. `node scripts/sample-questions.mjs` prints a sample.

## Auth and limits

Bots send `Authorization: Bearer <BOT_API_TOKEN>`. A wrong token is a `401`,
not a fallback to browser rules. Browsers send nothing and are rate limited by
IP through `mrtfacts_hit`; bots are not, since every Telegram player shares
the VPS's address. Submissions are 5 per 10 minutes per IP.

## Files

| Path | What it is |
|---|---|
| `run/*.js`, `question/*.js`, `leaderboard/*.js` | The endpoints. |
| `_lib/questions.js` | The question templates. Pure: no I/O. |
| `_lib/facts.js` | Station and line facts, read from Supabase and kept ten minutes. |
| `_lib/game.js` | Scoring, run checks, reply shapes. |
| `_lib/http.js` | Auth, rate limits, input checks, error replies. |
| `_lib/names.js` | Leaderboard name cleaning and the English and Chinese word filter. |
| `_lib/supabase.js` | Supabase REST with the service role key. |

Vercel does not route files under `_lib/`.
