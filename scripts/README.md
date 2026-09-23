# scripts

Run from the repo root. The Python scripts need Python 3.10 or later and no
dependencies; the Node scripts need Node 18 or later and no dependencies.

| Script | What it does |
|---|---|
| `fetch_wikidata.py` | Run once. Fetches opening dates, depth, former names and structure from Wikidata, fills gaps from Wikipedia infoboxes, joins them to `main-site/data/stations.geojson` by English name, writes `facts.json`, and prints coverage. |
| `seed_supabase.py` | Loads `facts.json` into `mrtfacts_stations` and `mrtfacts_lines`, joined to `mrtguessr_stations` on English name. Upserts, so safe to run again. `--dry-run` prints what it would send; `--sql` writes the same rows as the next numbered file in `migrations/`. |
| `sample-questions.mjs [count] [template]` | Prints generated questions from `facts.json` with the API's own generator, for checking by eye. |
| `check-sw.mjs` | Fails if `skipWaiting()` or `clients.claim()` appear outside the service worker's message handler, or other update bar rules break. |
| `check-precache.mjs` | Fails if a `PRECACHE` entry is missing on disk, or a module or data file is not precached. |
| `check-theme.mjs` | Fails if a page's pre-paint script drifts from the hours or key in `js/theme.js`. |

`facts.json` is committed: it is the one-time fetch the seed reads, so
seeding never needs Wikidata again. Nothing queries Wikidata at runtime.

## Coverage, from the fetch on 23 September 2026

| Field | Stations | From |
|---|---|---|
| Opening date | 148 of 184 | Wikidata (P1619, P729), with the earliest infobox date for interchanges |
| Former names | 103 | Wikipedia infobox `former` field; Wikidata has none with an end date |
| Structure | 139 | Wikidata class; an interchange only when its infobox names one kind |
| Depth | 22 | Mostly infoboxes. Seeded, but no question uses it |
| Line opening dates | 9 of 9 | The earlier of Wikidata and the infobox |

The 36 without an opening date are LRT stops whose Wikipedia titles redirect
to their line's article. That article's date is the line's, not the stop's,
so those stops are left without one.

The seed reads `SUPABASE_URL` and `SUPABASE_SERVICE_KEY` from the environment,
or from a `.env` in `scripts/` or the repo root (both gitignored).
