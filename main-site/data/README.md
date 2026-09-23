# data

`stations.geojson`: a snapshot of
[cheeaun/sgraildata](https://github.com/cheeaun/sgraildata),
`data/v1/sg-rail.geojson`, at commit `d64f9408` (12 July 2026), the same
snapshot MRT Station Guesser vendors and seeds `mrtguessr_stations` from.
184 stations with properties `name`, `name_zh` (Simplified Chinese),
`name_ta` and `codes`; an interchange is one feature with several codes.
Never fetched at runtime.

Two uses:

- The PWA's station list, precached so it works offline.
- `scripts/fetch_wikidata.py` joins facts to it by English name.

The stations in Supabase are MRT Station Guesser's `mrtguessr_stations`,
loaded from this same snapshot; this app adds only facts on top. To refresh,
rebuild this file with that repo's `scripts/vendor-sgraildata.mjs`, reseed
there, then run `fetch_wikidata.py` and `seed_supabase.py` here, and bump
`VERSION` in `sw.js`.
