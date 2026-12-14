# scripts

Run from the repo root. The Python scripts need Python 3.10 or later and no
dependencies; the Node scripts need Node 18 or later and no dependencies.

| Script | What it does |
|---|---|
| `fetch_wikidata.py` | Run once. Fetches opening dates, depth, former names and structure from Wikidata, fills gaps from Wikipedia infoboxes and then from Land Transport Guru's station fact boxes, joins them to `main-site/data/stations.geojson` by English name, writes `facts.json`, and prints coverage and any disagreement with Land Transport Guru. About four minutes: one Land Transport Guru page a second. |
| `seed_supabase.py` | Loads `facts.json` into `mrtfacts_stations` and `mrtfacts_lines`, joined to `mrtguessr_stations` on English name. Upserts, so safe to run again. `--dry-run` prints what it would send; `--sql` writes the same rows as the next numbered file in `migrations/`. |
| `sample-questions.mjs [count] [template]` | Prints generated questions from `facts.json` with the API's own generator, for checking by eye. |
| `test-chat.mjs` | Chat filter, rate limit, the host relay decisions and kicking a guest, with no DOM or network. |
| `test-match-store.mjs` | The remembered online match: 15 minute freshness, role, malformed input. |
| `test-match-ranked.mjs` | Ranked online matches: join rules, the run, question and answer API over an in-memory stand in for Supabase (guests copy the host's questions, own runs, misses, seat cap, ten minute window). |
| `check-sw.mjs` | Fails if `skipWaiting()` or `clients.claim()` appear outside the service worker's message handler, or other update bar rules break. |
| `check-precache.mjs` | Fails if a `PRECACHE` entry is missing on disk, or a module or data file is not precached. |
| `check-theme.mjs` | Fails if a page's pre-paint script drifts from the hours or key in `js/theme.js`. |
| `check-turn.mjs` | Fails if a `turn:` URL or a Cloudflare TURN variable shows up in anything the site serves (everything but `api/`). |

`facts.json` is committed: it is the one-time fetch the seed reads, so
seeding never needs Wikidata again. Nothing queries Wikidata at runtime.

## Coverage, from the fetch on 23 September 2026

| Field | Stations | From |
|---|---|---|
| Opening date | 184 of 184 | Wikidata (P1619, P729), with the earliest infobox date for interchanges; Land Transport Guru for 36 LRT stops |
| Former names | 103 | Wikipedia infobox `former` field; Wikidata has none with an end date |
| Structure | 175 | Wikidata class; an interchange only when its infobox names one kind; Land Transport Guru for 36 LRT stops |
| Depth | 22 | Mostly infoboxes. Seeded, but no question uses it |
| Line opening dates | 9 of 9 | The earlier of Wikidata and the infobox |

Most LRT stops' Wikipedia titles redirect to their line's article, whose date
is the line's, not the stop's; those are skipped, and Land Transport Guru
gives the stop's own. The 9 stations with no structure are interchanges that
are elevated or in a cutting on one line and underground on another.

Land Transport Guru is read from the fact box at the top of each station page
(structure, opening date per line), never from its prose, and only fills what
the first two sources leave empty. It disagreed once: Botanic Gardens, which
it dates 8 April 2011 against Wikipedia's 8 October 2011, the day the Circle
Line reached it. Wikipedia's is kept.

The seed reads `SUPABASE_URL` and `SUPABASE_SERVICE_KEY` from the environment,
or from a `.env` in `scripts/` or the repo root (both gitignored).
