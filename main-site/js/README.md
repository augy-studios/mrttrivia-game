# js

ES modules, loaded from `app.js`. Every file here must also be listed in
`PRECACHE` in `sw.js`; `scripts/check-precache.mjs` fails if one is missing.

| File | What it does |
|---|---|
| `app.js` | Boot and theme modal wiring. |
| `game.js` | The game screen: questions, answers, the result and submitting it. |
| `api.js` | Calls to `/api/`, and this browser's random `client_key`. |
| `leaderboard.js` | The leaderboard window, both boards. |
| `settings.js` | The settings window and the settings themselves, kept in local storage. |
| `stations.js` | The station list window, from `data/stations.geojson`. Works offline. |
| `lines.js` | Line colours for the station list. |
| `theme.js` | Theme system with time-based mode, from `uwuapps-theme.md`. |
| `icons.js` | Inline SVG icons. |
| `ui.js` | Icon hydration, modals, HTML escaping. |
| `update-bar.js` | Service worker registration and the update bar. |
