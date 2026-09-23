// The station list, from the vendored sgraildata snapshot. Precached, so it
// works offline. Names and codes only: the facts the questions ask about
// stay on the server.

import { lineOf } from "./lines.js";
import { escapeHtml, openModal } from "./ui.js";

const $ = (id) => document.getElementById(id);

let stations = null;

async function loadStations() {
  if (stations) return stations;
  const res = await fetch("/data/stations.geojson");
  if (!res.ok) throw new Error(`${res.status}`);
  const byName = new Map();
  for (const f of (await res.json()).features) {
    const p = f.properties;
    const name = p.name.replace(/\s+/g, " ").trim();
    const row = byName.get(name) ?? { name, zh: p.name_zh || "", codes: [] };
    for (const code of p.codes) if (!row.codes.includes(code)) row.codes.push(code);
    byName.set(name, row);
  }
  stations = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  return stations;
}

const squash = (s) => s.toLowerCase().replace(/[^a-z0-9㐀-鿿]/g, "");

function render() {
  const query = squash($("stationSearch").value);
  const shown = stations.filter(
    (s) => !query || squash(s.name).includes(query) || s.zh.includes(query) || s.codes.some((c) => squash(c).startsWith(query))
  );
  $("stationList").innerHTML = shown
    .map(
      (s) => `
        <li class="station">
          <span class="station-name">${escapeHtml(s.name)}${s.zh ? ` <span class="station-zh" lang="zh-Hans">${escapeHtml(s.zh)}</span>` : ""}</span>
          <span class="station-codes">${s.codes
            .map((c) => {
              const line = lineOf(c);
              return `<span class="chip code" title="${escapeHtml(line?.name ?? "")}"><span class="dot" style="--dot:${line?.color ?? "#748477"}"></span>${escapeHtml(c)}</span>`;
            })
            .join("")}</span>
        </li>`
    )
    .join("");
  $("stationCount").textContent =
    shown.length === stations.length ? `${stations.length} stations.` : `${shown.length} of ${stations.length} stations.`;
}

export async function openStations() {
  openModal("stationsModal");
  try {
    await loadStations();
    render();
  } catch {
    $("stationCount").textContent = "The station list did not load. Reload the page to try again.";
  }
}

export function initStations() {
  $("stationsBtn").addEventListener("click", openStations);
  $("stationSearch").addEventListener("input", () => stations && render());
}
