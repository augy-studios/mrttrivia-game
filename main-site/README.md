# main-site

What Vercel deploys, served at <https://mrttrivia.uwuapps.org>. No build
step: these files are served as they are, and `api/` holds the serverless
functions.

| Path | What it is |
|---|---|
| `index.html` | The game page. Its `<head>` is the template every other page copies. |
| `join.html` | Play together's guest page, `/join?id=CODE`, the page a QR code opens. |
| `404.html`, `404.css` | Not-found page. |
| `sw.js` | Service worker: offline shell, and the update bar's waiting worker. |
| `manifest.json` | PWA manifest. |
| `api/` | The game API, the only place questions are made and answers checked. See `api/README.md`. |
| `css/` | Theme system and app styles. |
| `js/` | ES modules. `app.js` is the entry point. |
| `data/` | Vendored sgraildata snapshot, for the station list. |
| `images/` | Manifest screenshots. |

**The game screen:** the page opens on a question and four buttons, with
nothing to read first. Tap an answer, or press 1 to 4: the right one is
marked, a wrong pick too, with the points and a fact. A bar under the score
drains while the speed bonus does. Ten questions make a game; the last shows
the score and a name field to add it to the leaderboard. A game left open
survives a reload on the same question, keyed by a random `client_key` in
local storage. The trophy button opens both leaderboards: best score, and
total points over every game added under a name.

**Anti-cheat:** the server already scores every answer and times it from
when the question was served, so a score cannot be sent in. What is left to
catch is a script playing the API. `mrtfacts_submit` (migration `004`)
refuses a finished game from the leaderboard, with a `409`, when:

| Code | When |
|---|---|
| `too_fast` | 3 or more right answers each came under a second after the question was served, round trip included. Wrong answers do not count, so tapping blindly is not caught. |
| `played_alongside` | Its answers switch back and forth with another game already submitted under the same name more than 4 times. Leaving a game half done, playing another and coming back is 2. It can still go in under another name. |

The game plays and scores as usual; only the leaderboard refuses it. There is
no answer time limit and no rate limit, so looking answers up, and farming
the total board one game at a time, are not caught.

**Settings:** the gear button holds the Telegram bot's `/settings` that mean
something on a page, kept in this browser's local storage and separate from
the bots':

| Setting | Default | What it does |
|---|---|---|
| Leaderboard name | not set | Checked by `/api/leaderboard/name`; also saved by every successful submit. |
| Add finished games automatically | off | Submits every finished game under the saved name. Needs a name; clearing it turns this off. |

The bots' "remove old game cards" is left out: there are no old cards here.

**The station list:** the button left of the trophy lists all stations with
their Chinese names and codes, searchable by name, code or Chinese name. It
reads the vendored snapshot, never the API, so it works offline. It holds no
facts the questions ask about.

**Play together:** the people button opens pairing, built to
`docs/STUN-p2p-spec.md` and `docs/CFTURN-p2p-spec.md` (`docs/pairing.md` has
the details). Pick **Phone as controller** and a phone mirrors this game and
answers on it; pick **Party** and up to eight players answer the same question
against the clock, with standings on the big screen. The host plays too by
default, tapping answers on the big screen (it takes one of the eight seats, so
seven phones); the lobby toggle **You: Play / Just show the screen** turns the
host into a display only. Phones join with the
six character code, the link, or the QR code. Party games are scored on the
host and stay off the leaderboard. The phones talk to this page directly;
the PeerJS broker only introduces them, and if a direct connection cannot
open in 15 seconds the phone asks `/api/turn` for a Cloudflare relay and
tries once more. The broker sees both devices' IP addresses, and so does
Cloudflare when the relay is used; it carries only encrypted data. PeerJS
loads from its CDN when someone opens pairing, and is never cached.

**Offline:** the page, its scripts, the station data and the Jua font are
precached, so the site loads with no connection and says questions need one,
with the station list a tap away. Nothing under `/api/` is ever cached.

**Updates:** a new service worker installs and waits. The update bar at the
top of the page offers Reload or Not now, and nothing reloads until the reader
asks. See `update-bar-spec.md` at the repo root.

**Theme:** `uwuapps-theme.md`, with the time-based mode: light, dark, or
following the clock (light 09:00 to 18:00). The pre-paint script in each
page's `<head>` resolves it before first paint.

Bump `VERSION` in `sw.js` on every change to anything in this directory.

## Online matches

**Find a match** (Play together, beside the party option) pairs a player with
strangers who are searching too, then plays a party quiz over the same
peer to peer pairing as a hosted party (STUN, with the Cloudflare TURN relay
as fallback). Controller mode is for your own phone and has no matchmaking.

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

## Environment variables (Vercel)

Documented in `.env.example`. `.vercelignore` keeps every env file out of
deployments, since anything in this directory would otherwise be served.

| Variable | Used for |
|---|---|
| `SUPABASE_URL` | The shared uwuapps project. Already set. |
| `SUPABASE_SERVICE_KEY` | Service role key. Server side only, never sent to a browser. Already set. |
| `BOT_API_TOKEN` | The bots' bearer token. New for this app. |

`LTA_ACCOUNT_KEY` exists on the project and is not used here.
