// Line colours for the station list, keyed by station code prefix. The three
// LRTs share a grey.

const LINES = {
  NS: { name: "North-South Line", color: "#d42e12" },
  EW: { name: "East-West Line", color: "#009645" },
  NE: { name: "North East Line", color: "#9900aa" },
  CC: { name: "Circle Line", color: "#fa9e0d" },
  DT: { name: "Downtown Line", color: "#005ec4" },
  TE: { name: "Thomson-East Coast Line", color: "#9d5b25" },
  BP: { name: "Bukit Panjang LRT", color: "#748477" },
  SK: { name: "Sengkang LRT", color: "#748477" },
  PG: { name: "Punggol LRT", color: "#748477" },
};

const PREFIXES = {
  NS: "NS", EW: "EW", CG: "EW", NE: "NE", CC: "CC", CE: "CC", DT: "DT", TE: "TE",
  BP: "BP", SE: "SK", SW: "SK", STC: "SK", PE: "PG", PW: "PG", PTC: "PG",
};

export function lineOf(code) {
  return LINES[PREFIXES[code.match(/^[A-Z]+/)?.[0]]] ?? null;
}
