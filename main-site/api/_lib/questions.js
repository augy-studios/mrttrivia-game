// Question generation. Every prompt, option and fact sentence is built from
// the structured fields; nothing is copied from a source's prose. A template
// that cannot be filled from what is populated returns null, and another is
// tried, so no question ever has an empty answer.
//
// Pure: no I/O. `rng(n)` returns an integer in [0, n).

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

export function longDate(iso) {
  const [y, m, d] = iso.split("-").map(Number);
  return `${d} ${MONTHS[m - 1]} ${y}`;
}

const yearOf = (iso) => Number(iso.slice(0, 4));

// For comparing names: "Harbour Front" and "HarbourFront" are one.
const key = (name) => name.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]/g, "");

function andList(items) {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

const pick = (rng, list) => list[rng(list.length)];

function sample(rng, list, n) {
  const copy = [...list];
  const out = [];
  while (out.length < n && copy.length) out.push(copy.splice(rng(copy.length), 1)[0]);
  return out;
}

const shuffle = (rng, list) => sample(rng, list, list.length);

// Distractors that share a line with the answer, when there are enough of
// them, so an option cannot be ruled out by which part of the island it is in.
function nearby(rng, station, pool, n) {
  const sameLine = pool.filter((o) => o.lines.some((l) => station.lines.includes(l)));
  return sample(rng, sameLine.length >= n ? sameLine : pool, n);
}

function build(rng, template, subject, prompt, correct, distractors, fact) {
  const options = shuffle(rng, [correct, ...distractors]);
  return { template, subject, prompt, options, answer_index: options.indexOf(correct), fact };
}

// "It opened on 17 April 2010." An interchange's date is its first line's.
function openedSentence(s) {
  if (!s.opened_date) return "";
  return ` It ${s.lines.length > 1 ? "first opened" : "opened"} on ${longDate(s.opened_date)}.`;
}

function alsoCalled(s, shown) {
  const others = s.former_names.filter((n) => n !== shown);
  return others.length ? ` It has also been called ${andList(others)}.` : "";
}

const stationSubject = (s) => `station:${s.id}`;

// "Bras Basah station was previously called what?"
function formerName({ stations, used, rng }) {
  const candidates = stations.filter((s) => s.former_names.length && !used.has(stationSubject(s)));
  if (!candidates.length) return null;
  const s = pick(rng, candidates);
  const answer = pick(rng, s.former_names);

  const own = new Set([key(s.name_en), ...s.former_names.map(key)]);
  const pool = new Map();
  for (const o of stations) {
    if (o.id === s.id) continue;
    for (const name of o.former_names) if (!own.has(key(name))) pool.set(key(name), name);
  }
  if (pool.size < 3) return null;

  return build(
    rng,
    "former_name",
    stationSubject(s),
    `${s.name_en} station was previously called what?`,
    answer,
    sample(rng, [...pool.values()], 3),
    `${s.name_en} station was previously called ${answer}.${alsoCalled(s, answer)}${openedSentence(s)}`
  );
}

// "Which station was once called Museum?" Only for a former name that
// belongs to one station, so the answer is not in doubt.
function formerStation({ stations, used, rng }) {
  const owners = new Map();
  for (const s of stations) for (const name of s.former_names) owners.set(key(name), (owners.get(key(name)) ?? 0) + 1);

  const candidates = stations.flatMap((s) =>
    used.has(stationSubject(s)) ? [] : s.former_names.filter((n) => owners.get(key(n)) === 1).map((n) => [s, n])
  );
  if (!candidates.length) return null;
  const [s, former] = pick(rng, candidates);

  // Queenstown is left out of "which station was once called Queenstown".
  const pool = stations.filter((o) => o.id !== s.id && key(o.name_en) !== key(former));
  if (pool.length < 3) return null;

  return build(
    rng,
    "former_station",
    stationSubject(s),
    `Which station was once called ${former}?`,
    s.name_en,
    nearby(rng, s, pool, 3).map((o) => o.name_en),
    `${s.name_en} station was once called ${former}.${alsoCalled(s, former)}${openedSentence(s)}`
  );
}

// "Esplanade station opened in which year?" Wrong years are ones in which
// some other station did open, close to the right one.
function openedYear({ stations, used, rng, thisYear }) {
  const dated = stations.filter((s) => s.opened_date);
  const candidates = dated.filter((s) => !used.has(stationSubject(s)));
  if (!candidates.length) return null;
  const s = pick(rng, candidates);
  const year = yearOf(s.opened_date);

  const near = [...new Set(dated.map((o) => yearOf(o.opened_date)))].filter((y) => y !== year && Math.abs(y - year) <= 8);
  const wrong = sample(rng, near, 3);
  // A quiet stretch of years: fill with neighbours that are not in the future.
  for (let step = 1; wrong.length < 3 && step < 40; step++) {
    for (const y of [year - step, year + step]) {
      if (wrong.length < 3 && y !== year && y >= 1985 && y <= thisYear && !wrong.includes(y)) wrong.push(y);
    }
  }
  if (wrong.length < 3) return null;

  const first = s.lines.length > 1 ? "first opened" : "opened";
  return build(
    rng,
    "opened_year",
    stationSubject(s),
    `${s.name_en} station ${first} in which year?`,
    String(year),
    wrong.map(String),
    `${s.name_en} station ${first} on ${longDate(s.opened_date)}.${s.former_names.length ? ` It was once called ${andList(s.former_names)}.` : ""}`
  );
}

// "Which of these stations opened first?" The others all opened in later
// years, and each in a different year, so there is no near tie.
function openedFirst({ stations, used, rng }) {
  const dated = stations.filter((s) => s.opened_date);
  const candidates = dated.filter((s) => !used.has(stationSubject(s)));

  for (let attempt = 0; attempt < 12 && candidates.length; attempt++) {
    const s = pick(rng, candidates);
    const year = yearOf(s.opened_date);
    const later = dated.filter((o) => yearOf(o.opened_date) > year);
    const soon = later.filter((o) => yearOf(o.opened_date) <= year + 10);

    const byYear = new Map();
    for (const o of shuffle(rng, soon.length >= 6 ? soon : later)) {
      if (!byYear.has(yearOf(o.opened_date))) byYear.set(yearOf(o.opened_date), o);
    }
    if (byYear.size < 3) continue;

    const others = sample(rng, [...byYear.values()], 3).sort((a, b) => a.opened_date.localeCompare(b.opened_date));
    const rest = others.map((o, i) => (i === 0 ? `${o.name_en} opened in ${yearOf(o.opened_date)}` : `${o.name_en} in ${yearOf(o.opened_date)}`));
    return build(
      rng,
      "opened_first",
      stationSubject(s),
      "Which of these stations opened first?",
      s.name_en,
      others.map((o) => o.name_en),
      `${s.name_en} opened first, on ${longDate(s.opened_date)}. ${andList(rest)}.`
    );
  }
  return null;
}

// "Which of these stations is elevated?" One of a kind among three of the
// other. Interchanges that are elevated on one line and underground on
// another have no structure, so they never appear. Nor do LRT stops: every
// one is elevated, so an LRT name would give the answer away.
const LRT = new Set(["BP", "SK", "PG"]);
const isLrtOnly = (s) => s.lines.length > 0 && s.lines.every((l) => LRT.has(l));

function structure({ stations, used, rng }) {
  const kind = pick(rng, ["elevated", "underground"]);
  const other = kind === "elevated" ? "underground" : "elevated";
  const mrt = stations.filter((s) => !isLrtOnly(s));
  const candidates = mrt.filter((s) => s.structure === kind && !used.has(stationSubject(s)));
  const pool = mrt.filter((s) => s.structure === other);
  if (!candidates.length || pool.length < 3) return null;

  const s = pick(rng, candidates);
  const others = nearby(rng, s, pool, 3);
  return build(
    rng,
    "structure",
    stationSubject(s),
    `Which of these stations is ${kind}?`,
    s.name_en,
    others.map((o) => o.name_en),
    `${s.name_en} station is ${kind}. ${andList(others.map((o) => o.name_en))} are ${other}.`
  );
}

// "Which of these lines opened first?" Four lines, the first at least three
// months ahead of the next, so the North-South and East-West Lines, five
// weeks apart in 1987, are never the deciding pair.
const LINE_GAP_DAYS = 90;

function lineFirst({ lines, used, rng }) {
  if (lines.length < 4) return null;
  for (let attempt = 0; attempt < 20; attempt++) {
    const four = sample(rng, lines, 4).sort((a, b) => a.opened_date.localeCompare(b.opened_date));
    const gap = (Date.parse(four[1].opened_date) - Date.parse(four[0].opened_date)) / 86_400_000;
    const subject = `lines:${four.map((l) => l.code).sort().join(",")}`;
    if (gap < LINE_GAP_DAYS || used.has(subject)) continue;

    const [first, ...others] = four;
    const rest = others.map((l) => `the ${l.name} in ${yearOf(l.opened_date)}`);
    return build(
      rng,
      "line_first",
      subject,
      "Which of these lines opened first?",
      first.name,
      others.map((l) => l.name),
      `The ${first.name} opened first, on ${longDate(first.opened_date)}. Then came ${andList(rest)}.`
    );
  }
  return null;
}

// Former names are the least known facts and the best questions, so they
// come up most. `most` caps each kind per game; the caps add up to more than
// ten, so a game can always be filled.
export const TEMPLATES = {
  former_name: { weight: 30, most: 4, make: formerName },
  former_station: { weight: 20, most: 3, make: formerStation },
  opened_year: { weight: 18, most: 3, make: openedYear },
  opened_first: { weight: 12, most: 2, make: openedFirst },
  structure: { weight: 12, most: 2, make: structure },
  line_first: { weight: 8, most: 1, make: lineFirst },
};

// Templates in a weighted random order; the first that can be filled wins.
// `asked` is the templates already used this game, in order. The previous
// one is tried only when nothing else can be filled, so the same kind of
// question never comes twice in a row by chance.
export function generate({ stations, lines, used = new Set(), asked = [], rng, thisYear = new Date().getFullYear() }) {
  const ctx = { stations, lines, used, rng, thisYear };
  const last = asked.at(-1) ?? null;
  const count = (name) => asked.filter((t) => t === name).length;
  const left = Object.entries(TEMPLATES).filter(([name, t]) => name !== last && count(name) < t.most);
  while (left.length) {
    const total = left.reduce((sum, [, t]) => sum + t.weight, 0);
    let roll = rng(total);
    const i = left.findIndex(([, t]) => (roll -= t.weight) < 0);
    const [, template] = left.splice(i, 1)[0];
    const question = template.make(ctx);
    if (question) return question;
  }
  return TEMPLATES[last]?.make(ctx) ?? null;
}
