// Station and line facts for the question generator, read from Supabase and
// kept for a while in the warm function. They change only when reseeded.

import { rest } from "./supabase.js";

const TTL_MS = 10 * 60_000;

let cached = null;

export async function loadFacts() {
  if (cached && Date.now() - cached.at < TTL_MS) return cached.data;

  const [stations, lines] = await Promise.all([
    rest("mrtfacts_station_facts?select=id,name_en,lines,opened_date,former_names,structure"),
    rest("mrtfacts_lines?select=code,name,opened_date"),
  ]);

  // A date still in the future is a plan, not a fact yet.
  const today = new Date().toISOString().slice(0, 10);
  const data = {
    stations: (stations ?? []).map((s) => ({
      ...s,
      lines: s.lines ?? [],
      former_names: s.former_names ?? [],
      opened_date: s.opened_date && s.opened_date <= today ? s.opened_date : null,
    })),
    lines: (lines ?? []).filter((l) => l.opened_date && l.opened_date <= today),
  };
  cached = { at: Date.now(), data };
  return data;
}
