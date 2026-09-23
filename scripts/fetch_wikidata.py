"""Fetches station and line facts once, and reports coverage.

    python scripts/fetch_wikidata.py

Wikidata first, through the Wikidata Query Service. Where a field is empty
there, the English Wikipedia infobox fills it: that is where former names and
most depths are. Joined to main-site/data/stations.geojson by English name,
through each station's Wikipedia article and its Wikidata item.

Land Transport Guru's station pages come third, for opening date and
structure only, from the fact box at the top of each page and never from its
prose. It fills what the other two leave empty, mostly LRT stops, and where
it disagrees with them the run says so, for checking by eye.

Writes scripts/facts.json, which seed_supabase.py loads. Nothing here runs
at request time. Standard library only.
"""

from __future__ import annotations

import html
import json
import re
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
STATIONS = ROOT / "main-site" / "data" / "stations.geojson"
OUT = ROOT / "scripts" / "facts.json"

WDQS = "https://query.wikidata.org/sparql"
WIKIPEDIA = "https://en.wikipedia.org/w/api.php"
LTG = "https://landtransportguru.net"
# Posts, where the station pages are. robots.txt disallows only wp-admin.
LTG_SITEMAPS = ["post-sitemap.xml", "post-sitemap2.xml", "post-sitemap3.xml", "addl-sitemap.xml"]
# One page a second.
LTG_DELAY_S = 1.0
USER_AGENT = "mrttrivia-seed/1.0 (https://mrttrivia.uwuapps.org; one-time enrichment)"

# Station code prefix to line code, as MRT Station Guesser's seed maps them
# into mrtguessr_stations.lines.
PREFIX_TO_LINE = {
    "NS": "NS", "EW": "EW", "CG": "EW", "NE": "NE", "CC": "CC", "CE": "CC", "DT": "DT", "TE": "TE",
    "BP": "BP", "SE": "SK", "SW": "SK", "STC": "SK", "PE": "PG", "PW": "PG", "PTC": "PG",
}

# Line code to the name questions print, and its Wikipedia article.
LINES = {
    "NS": ("North-South Line", "North–South MRT line"),
    "EW": ("East-West Line", "East–West MRT line"),
    "NE": ("North East Line", "North East MRT line"),
    "CC": ("Circle Line", "Circle MRT line"),
    "DT": ("Downtown Line", "Downtown MRT line"),
    "TE": ("Thomson-East Coast Line", "Thomson–East Coast MRT line"),
    "BP": ("Bukit Panjang LRT", "Bukit Panjang LRT line"),
    "SK": ("Sengkang LRT", "Sengkang LRT line"),
    "PG": ("Punggol LRT", "Punggol LRT line"),
}


def get_json(url: str, data: dict | None = None) -> dict:
    body = urllib.parse.urlencode(data).encode() if data else None
    req = urllib.request.Request(url, data=body, headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
    for attempt in range(3):
        try:
            with urllib.request.urlopen(req, timeout=90) as res:
                return json.load(res)
        except Exception as err:  # noqa: BLE001 - both services throttle; retry a little
            if attempt == 2:
                raise
            print(f"  retrying after {err!r}", file=sys.stderr)
            time.sleep(5 * (attempt + 1))
    return {}


def sparql(query: str) -> list[dict]:
    rows = get_json(WDQS, {"query": query, "format": "json"})["results"]["bindings"]
    return [{k: v["value"] for k, v in row.items()} for row in rows]


def norm(name: str) -> str:
    name = re.sub(r"\b(mrt|lrt)\b|\bstation\b", "", name, flags=re.I)
    return re.sub(r"[^a-z0-9]", "", name.casefold())


def lines_for(codes: list[str]) -> list[str]:
    out = []
    for code in codes:
        prefix = re.match(r"[A-Z]+", code)
        line = PREFIX_TO_LINE.get(prefix.group(0) if prefix else "")
        if line is None:
            sys.exit(f"unknown station code prefix: {code}")
        if line not in out:
            out.append(line)
    return out


# Wikipedia.


def articles(titles: list[str]) -> dict[str, dict]:
    """Requested title -> {title, qid, wikitext}, following redirects."""
    found: dict[str, dict] = {}
    for i in range(0, len(titles), 50):
        batch = titles[i : i + 50]
        data = get_json(
            WIKIPEDIA,
            {
                "action": "query", "format": "json", "formatversion": "2", "redirects": "1",
                "prop": "revisions|pageprops", "rvprop": "content", "rvslots": "main",
                "ppprop": "wikibase_item", "titles": "|".join(batch),
            },
        )
        q = data.get("query", {})
        # A redirect's target is what comes back; walk the chain back to the asked title.
        back = {}
        for step in q.get("normalized", []) + q.get("redirects", []):
            back[step["to"]] = back.get(step["from"], step["from"])
        for page in q.get("pages", []):
            if page.get("missing") or "revisions" not in page:
                continue
            asked = page["title"]
            while asked in back and asked not in batch:
                asked = back[asked]
            found[asked] = {
                "title": page["title"],
                "qid": page.get("pageprops", {}).get("wikibase_item"),
                "wikitext": page["revisions"][0]["slots"]["main"]["content"],
            }
        time.sleep(0.5)
    return found


def infobox_field(wikitext: str, name: str) -> str:
    """The raw value of `| name = ...` up to the next field, templates intact."""
    m = re.search(rf"^\s*\|\s*{name}\s*=(.*?)(?=^\s*\||^\}}\}}|\Z)", wikitext, re.M | re.S)
    return m.group(1).strip() if m else ""


def plain(value: str) -> str:
    """Wikitext to plain text: refs, comments, templates and links reduced."""
    value = re.sub(r"<!--.*?-->", "", value, flags=re.S)
    value = re.sub(r"<ref[^>]*/>", "", value)
    value = re.sub(r"<ref[^>]*>.*?</ref>", "", value, flags=re.S)
    value = re.sub(r"<br\s*/?>", "\n", value, flags=re.I)
    value = re.sub(r"<[^>]+>", "", value)
    for _ in range(3):
        value = re.sub(r"\{\{(?:nowrap|small|lang\|[a-z-]+)\|([^{}]*)\}\}", r"\1", value, flags=re.I)
        value = re.sub(r"\{\{[^{}]*\}\}", "", value)
    value = re.sub(r"\[\[(?:[^|\]]*\|)?([^\]]*)\]\]", r"\1", value)
    value = re.sub(r"'{2,}", "", value)
    return html.unescape(value).strip()


MONTHS = {m: i for i, m in enumerate(
    ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october",
     "november", "december"], 1)}


def infobox_dates(value: str) -> list[str]:
    dates = [
        f"{y}-{int(m):02d}-{int(d):02d}"
        for y, m, d in re.findall(r"\{\{\s*start date(?: and age)?\s*\|(?:[a-z]+=[a-z]+\|)*\s*(\d{4})\|(\d{1,2})\|(\d{1,2})", value, re.I)
    ]
    for d, mon, y in re.findall(r"\b(\d{1,2}) ([A-Z][a-z]+) (\d{4})\b", plain(value)):
        if mon.lower() in MONTHS:
            dates.append(f"{y}-{MONTHS[mon.lower()]:02d}-{int(d):02d}")
    return sorted(dates)


def infobox_depth(value: str) -> float | None:
    metres = [float(n) for n in re.findall(r"\{\{\s*convert\s*\|\s*([\d.]+)\s*\|\s*m\b", value, re.I)]
    metres += [float(n) for n in re.findall(r"\b([\d.]+)\s*(?:m|metres|meters)\b", plain(value))]
    return max(metres) if metres else None


def infobox_former(value: str, current: str) -> list[str]:
    text = plain(value)
    out = []
    for part in re.split(r"\n|,|;|/|\bor\b|\band\b", text):
        name = re.sub(r"\(.*?\)|\[.*?\]", "", part).strip(" .:-–\t")
        name = re.sub(r"\s+(MRT|LRT)?\s*station$", "", name, flags=re.I).strip()
        if not name or len(name) > 40 or norm(name) == norm(current):
            continue
        if not re.search(r"[A-Za-z]", name) or re.match(r"^(none|n/?a)$", name, re.I):
            continue
        if name not in out:
            out.append(name)
    return out


STRUCTURES = {"underground", "elevated", "at-grade"}


def structure_kinds(value: str) -> set[str]:
    """Kinds named in a structure field. "Subsurface" (a station in a cutting,
    such as Bishan's North-South Line platforms) is its own kind, outside
    STRUCTURES, so a station with it never gets a structure."""
    text = plain(value).lower()
    kinds = {k for k, pat in (("underground", r"underground"), ("elevated", r"elevated|viaduct"),
                              ("at-grade", r"at[- ]grade|ground level|(?<!sub)surface")) if re.search(pat, text)}
    if "subsurface" in text:
        kinds.add("subsurface")
    return kinds


# Land Transport Guru.


def get_text(url: str) -> str:
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    for attempt in range(3):
        try:
            with urllib.request.urlopen(req, timeout=60) as res:
                return res.read().decode("utf-8", "replace")
        except Exception as err:  # noqa: BLE001 - retry a little, like the others
            if attempt == 2:
                raise
            print(f"  retrying after {err!r}", file=sys.stderr)
            time.sleep(5 * (attempt + 1))
    return ""


def ltg_pages() -> dict[str, str]:
    """Normalised station name -> its page, from the sitemaps."""
    pages = {}
    for sitemap in LTG_SITEMAPS:
        for url in re.findall(r"<loc><!\[CDATA\[([^\]]+)\]\]></loc>", get_text(f"{LTG}/{sitemap}")):
            m = re.match(rf"{re.escape(LTG)}/([a-z0-9-]+)-station/$", url)
            if m:
                pages.setdefault(norm(m.group(1)), url)
    return pages


LTG_FIELDS = {"address": "address", "line served": "lines", "lines served": "lines", "operator": "operators",
              "operators": "operators", "structure": "structure", "platform": "platform", "platforms": "platform",
              "opened": "opened", "opened on": "opened"}


def ltg_box(url: str) -> dict[str, list[str]]:
    """The fact box at the top of a station page: field -> its lines, such as
    opened -> ["12 Dec 1987 (NSL)", "20 Jun 2003 (NEL)"]. It ends where the
    first paragraph of prose begins."""
    raw = re.sub(r"(?s)<(script|style)\b.*?</\1>", "", get_text(url))
    raw = re.sub(r"<br\s*/?>|</(p|tr|li|h\d|div|td|th)>", "\n", raw)
    lines = [re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", " ", l))).strip() for l in raw.split("\n")]
    lines = [l for l in lines if l]
    box, field = {}, None
    start = next((i for i, l in enumerate(lines) if l == "Address"), None)
    if start is None:
        return box
    for line in lines[start:]:
        if len(line) > 120:
            break
        key = LTG_FIELDS.get(line.lower())
        if key:
            field = key
            box.setdefault(field, [])
        elif field:
            box[field].append(line)
    return box


MONTHS_SHORT = {m[:3]: i for m, i in MONTHS.items()}


def ltg_dates(values: list[str]) -> list[str]:
    out = []
    for v in values:
        m = re.match(r"(\d{1,2}) ([A-Za-z]{3})[a-z]* (\d{4})", v)
        if m and m[2].lower() in MONTHS_SHORT:
            out.append(f"{m[3]}-{MONTHS_SHORT[m[2].lower()]:02d}-{int(m[1]):02d}")
    return sorted(out)


# Wikidata.


def wikidata(qids: list[str]) -> dict[str, dict]:
    values = " ".join(f"wd:{q}" for q in qids)
    facts = {q: {"opened": [], "depth": None, "former": [], "structure": set()} for q in qids}

    # P1619 date of official opening, P729 service entry, P571 inception, to the day.
    for row in sparql(f"""
        SELECT ?s ?prop ?date WHERE {{
          VALUES ?s {{ {values} }}
          VALUES ?prop {{ "P1619" "P729" "P571" }}
          BIND(IRI(concat("http://www.wikidata.org/prop/", ?prop)) AS ?p)
          BIND(IRI(concat("http://www.wikidata.org/prop/statement/value/", ?prop)) AS ?psv)
          ?s ?p ?st . ?st ?psv ?v . ?v wikibase:timeValue ?date ; wikibase:timePrecision ?precision .
          FILTER(?precision >= 11)
        }}"""):
        facts[row["s"].rsplit("/", 1)[-1]]["opened"].append((row["prop"], row["date"][:10]))

    # P4511 vertical depth, in metres.
    for row in sparql(f"""
        SELECT ?s ?metres WHERE {{
          VALUES ?s {{ {values} }}
          ?s p:P4511/psn:P4511/wikibase:quantityAmount ?metres .
        }}"""):
        f = facts[row["s"].rsplit("/", 1)[-1]]
        f["depth"] = max(f["depth"] or 0, abs(float(row["metres"])))

    # A name statement with an end date is a former name.
    for row in sparql(f"""
        SELECT ?s ?name WHERE {{
          VALUES ?s {{ {values} }}
          VALUES ?p {{ p:P1448 p:P2561 }}
          ?s ?p ?st . ?st ?ps ?name ; pq:P582 ?end .
          FILTER(isLiteral(?name) && lang(?name) IN ("en", ""))
        }}"""):
        facts[row["s"].rsplit("/", 1)[-1]]["former"].append(row["name"])

    # "underground station", "elevated station" and the like, by class label.
    for row in sparql(f"""
        SELECT ?s ?label WHERE {{
          VALUES ?s {{ {values} }}
          ?s wdt:P31 ?cls . ?cls rdfs:label ?label FILTER(lang(?label) = "en")
        }}"""):
        facts[row["s"].rsplit("/", 1)[-1]]["structure"] |= structure_kinds(row["label"])
    return facts


def first_date(wd: list[tuple[str, str]]) -> str | None:
    """Official opening first, then service entry, then inception."""
    for prop in ("P1619", "P729", "P571"):
        dates = sorted(d for p, d in wd if p == prop)
        if dates:
            return dates[0]
    return None


def main() -> int:
    sys.stdout.reconfigure(encoding="utf-8")

    ours: dict[str, dict] = {}
    for f in json.loads(STATIONS.read_text(encoding="utf-8"))["features"]:
        name = re.sub(r"\s+", " ", f["properties"]["name"]).strip()
        row = ours.setdefault(
            name.casefold(), {"name_en": name, "name_zh": f["properties"].get("name_zh") or None, "codes": []}
        )
        row["codes"] += [c for c in f["properties"]["codes"] if c not in row["codes"]]
    stations = sorted(ours.values(), key=lambda s: s["name_en"])
    for s in stations:
        s["lines"] = lines_for(s["codes"])

    # One article per station. MRT first, then LRT, then the combined form.
    print("finding Wikipedia articles")
    wanted = {}
    for s in stations:
        lrt_only = all(l in ("BP", "SK", "PG") for l in s["lines"])
        kinds = ["LRT", "MRT", "MRT/LRT"] if lrt_only else ["MRT", "LRT", "MRT/LRT"]
        wanted[s["name_en"]] = [f"{s['name_en']} {k} station" for k in kinds]
    pages = articles(sorted({t for ts in wanted.values() for t in ts}))
    # Most LRT stops redirect to their line's article, whose opening date and
    # item are the line's, not the stop's. Only a station article counts.
    pages = {asked: p for asked, p in pages.items() if p["title"].lower().endswith("station")}
    # Every article found, not just the first: Bukit Panjang's LRT stop has
    # its own article and opened sixteen years before the MRT station.
    for s in stations:
        s["_pages"] = [pages[t] for t in wanted[s["name_en"]] if t in pages]

    line_pages = articles([title for _, title in LINES.values()])

    qids = sorted({p["qid"] for s in stations for p in s["_pages"] if p["qid"]})
    qids += [p["qid"] for p in line_pages.values() if p["qid"]]
    print(f"querying Wikidata for {len(qids)} items")
    wd = wikidata(qids)

    print("reading Land Transport Guru station pages")
    ltg_urls = ltg_pages()
    boxes = {}
    for s in stations:
        url = ltg_urls.get(norm(s["name_en"]))
        if url:
            boxes[s["name_en"]] = (url, ltg_box(url))
            time.sleep(LTG_DELAY_S)

    out_stations = []
    disagreements = []
    for s in stations:
        found = s.pop("_pages")
        page = found[0] if found else None
        facts = wd.get(page["qid"]) if page and page["qid"] else None
        text = page["wikitext"] if page else ""
        src = {}

        # The earliest opening anywhere: Wikidata often dates an interchange
        # by one line only (Botanic Gardens by its 2015 Downtown Line
        # platforms, not the Circle Line's in 2011), and the infobox lists
        # each line. Inception is a last resort; it can be groundbreaking.
        dated = []
        for p in found:
            f = wd.get(p["qid"]) if p["qid"] else None
            dated += [(d, "wikidata") for prop, d in (f["opened"] if f else []) if prop in ("P1619", "P729")]
            dated += [(d, "wikipedia") for d in infobox_dates(infobox_field(p["wikitext"], "opened") or infobox_field(p["wikitext"], "opening"))]
        if not dated:
            dated = [(d, "wikidata") for p in found for prop, d in (wd.get(p["qid"], {}).get("opened", [])) if prop == "P571"]
        opened, source = min(dated) if dated else (None, None)
        if opened:
            src["opened_date"] = source

        depth = facts["depth"] if facts and facts["depth"] else None
        if depth:
            src["depth_m"] = "wikidata"
        else:
            depth = infobox_depth(infobox_field(text, "depth"))
            if depth:
                src["depth_m"] = "wikipedia"

        former = [n for p in found for n in (wd.get(p["qid"], {}).get("former", []) if p["qid"] else [])]
        if former:
            src["former_names"] = "wikidata"
        for p in found:
            for name in infobox_former(infobox_field(p["wikitext"], "former"), s["name_en"]):
                if norm(name) not in {norm(f) for f in former}:
                    former.append(name)
                    src["former_names"] = src.get("former_names", "wikipedia")

        # Wikidata gives an interchange one class for the whole station, so
        # Bishan comes back underground for its Circle Line platforms. Where a
        # station has more than one line, the infobox must name one kind and
        # Wikidata must not disagree.
        wd_kinds = set().union(*(wd[p["qid"]]["structure"] for p in found if p["qid"] in wd))
        wp_kinds = set().union(*(structure_kinds(infobox_field(p["wikitext"], "structure")) for p in found))
        structure = None
        if len(s["lines"]) > 1:
            if len(wp_kinds) == 1 and wd_kinds <= wp_kinds:
                structure, src["structure"] = next(iter(wp_kinds)), "wikipedia"
        elif len(wd_kinds) == 1:
            structure, src["structure"] = next(iter(wd_kinds)), "wikidata"
        elif len(wp_kinds) == 1:
            structure, src["structure"] = next(iter(wp_kinds)), "wikipedia"

        # Land Transport Guru's box lists each line's opening and structure,
        # so one kind there covers every line of an interchange.
        ltg_url, box = boxes.get(s["name_en"], (None, {}))
        ltg_opened = ltg_dates(box.get("opened", []))
        ltg_kinds = set().union(*(structure_kinds(v) for v in box.get("structure", [])))
        if ltg_opened and not opened:
            opened, src["opened_date"] = ltg_opened[0], "ltg"
        elif ltg_opened and opened != ltg_opened[0]:
            disagreements.append(f"{s['name_en']}: opened {opened} ({src['opened_date']}), LTG {ltg_opened[0]}")
        if ltg_kinds and structure is None and len(ltg_kinds) == 1:
            structure, src["structure"] = next(iter(ltg_kinds)), "ltg"
        elif ltg_kinds and structure and structure not in ltg_kinds:
            disagreements.append(f"{s['name_en']}: structure {structure} ({src['structure']}), LTG {sorted(ltg_kinds)}")
        if structure not in STRUCTURES:
            structure = None
            src.pop("structure", None)

        out_stations.append(
            {
                **s,
                "opened_date": opened,
                "depth_m": depth,
                "former_names": former,
                "structure": structure,
                "wikipedia": page["title"] if page else None,
                "wikidata": page["qid"] if page else None,
                "ltg": ltg_url,
                "sources": src,
            }
        )

    # A line's first section, so the earlier of the two sources: Wikidata dates
    # the East-West Line to 1989, the year it stopped sharing track, not 1987.
    out_lines = []
    for code, (name, title) in LINES.items():
        page = line_pages.get(title)
        facts = wd.get(page["qid"]) if page and page["qid"] else None
        candidates = []
        if facts and first_date(facts["opened"]):
            candidates.append((first_date(facts["opened"]), "wikidata"))
        if page:
            dates = infobox_dates(infobox_field(page["wikitext"], "open") or infobox_field(page["wikitext"], "opened"))
            if dates:
                candidates.append((dates[0], "wikipedia"))
        opened, source = min(candidates) if candidates else (None, None)
        out_lines.append({"code": code, "name": name, "wikipedia": title, "opened_date": opened, "source": source})

    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(
        json.dumps({"stations": out_stations, "lines": out_lines}, ensure_ascii=False, indent=1), encoding="utf-8"
    )

    n = len(out_stations)

    def count(field):
        by = {k: sum(1 for s in out_stations if s["sources"].get(field) == k) for k in ("wikidata", "wikipedia", "ltg")}
        return f"{sum(by.values()):>4} of {n}   ({by['wikidata']} Wikidata, {by['wikipedia']} Wikipedia, {by['ltg']} LTG)"

    print(f"\n{n} stations, {sum(1 for s in out_stations if s['wikipedia'])} with a Wikipedia article, "
          f"{sum(1 for s in out_stations if s['ltg'])} with a Land Transport Guru page")
    print(f"opening date   {count('opened_date')}")
    print(f"depth          {count('depth_m')}")
    print(f"former names   {count('former_names')}")
    print(f"structure      {count('structure')}")
    print("\nlines:")
    for line in out_lines:
        print(f"  {line['code']}  {line['opened_date'] or 'MISSING'}  ({line['source']})")
    missing = [s["name_en"] for s in out_stations if not s["wikipedia"] and not s["ltg"]]
    if missing:
        print(f"\nno source page found: {', '.join(missing)}")
    if disagreements:
        print("\nLand Transport Guru disagrees (the earlier sources are kept):\n  " + "\n  ".join(disagreements))
    print(f"\nwrote {OUT.relative_to(ROOT)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
