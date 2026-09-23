# main-site

What Vercel deploys, served at <https://mrttrivia.uwuapps.org>. No build
step: these files are served as they are, and `api/` holds the serverless
functions.

| Path | What it is |
|---|---|
| `index.html` | The game page. Its `<head>` is the template every other page copies. |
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

## Environment variables (Vercel)

Documented in `.env.example`. `.vercelignore` keeps every env file out of
deployments, since anything in this directory would otherwise be served.

| Variable | Used for |
|---|---|
| `SUPABASE_URL` | The shared uwuapps project. Already set. |
| `SUPABASE_SERVICE_KEY` | Service role key. Server side only, never sent to a browser. Already set. |
| `BOT_API_TOKEN` | The bots' bearer token. New for this app. |

`LTA_ACCOUNT_KEY` exists on the project and is not used here.
