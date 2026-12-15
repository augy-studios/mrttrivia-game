#!/usr/bin/env node
// Tests for ranked online matches, with no browser and no database:
//
//   node scripts/test-match-ranked.mjs
//
// 1. api/_lib/race.js: who may join a match, and who keeps a seat.
// 2. api/run/new.js, api/question/new.js, api/question/answer.js and
//    api/leaderboard/submit.js against an in-memory stand in for the Supabase
//    REST calls: solo runs work before migration 007, a host opens a match,
//    guests get runs of their own, seven guests at most, ten minutes to join,
//    a seat lost in a tie is given back, a guest's questions are the host's
//    in the host's order, each player answers and submits its own run, and a
//    miss can be recorded.

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

process.env.SUPABASE_URL = "https://db.test";
process.env.SUPABASE_SERVICE_KEY = "test-key";

const { planJoin, holdsSeat, MATCH_FRESH_MS, MATCH_MAX_PLAYERS } = await import("../main-site/api/_lib/race.js");
const runNew = (await import("../main-site/api/run/new.js")).default;
const questionNew = (await import("../main-site/api/question/new.js")).default;
const questionAnswer = (await import("../main-site/api/question/answer.js")).default;
const submit = (await import("../main-site/api/leaderboard/submit.js")).default;

let passed = 0;
const test = async (name, fn) => {
  try {
    await fn();
    passed++;
  } catch (err) {
    process.stderr.write(`FAIL ${name}\n  ${err.stack ?? err.message}\n`);
    process.exitCode = 1;
  }
};

const KEY = (c) => `${c}`.repeat(24);

/* ---- join rules ---- */

const row = (id, key, age = 0) => ({ id, client_key: key, question_count: 10, created_at: new Date(Date.now() - age).toISOString() });

await test("planJoin: a new guest gets the host's question count", () => {
  assert.deepEqual(planJoin([row("a", KEY("a"))], KEY("b"), Date.now()), { question_count: 10 });
});

await test("planJoin: a client with a run in the match gets it back", () => {
  const rows = [row("a", KEY("a")), row("b", KEY("b"))];
  assert.equal(planJoin(rows, KEY("b"), Date.now()).existing.id, "b");
  assert.equal(planJoin(rows, KEY("a"), Date.now()).existing.id, "a", "the host too");
});

await test("planJoin: a member's repeat join gives its run back even after the join window", () => {
  const rows = [row("a", KEY("a"), MATCH_FRESH_MS + 60000), row("b", KEY("b"), MATCH_FRESH_MS + 59000)];
  assert.equal(planJoin(rows, KEY("b"), Date.now()).existing.id, "b", "a reload late in a long match is not a new join");
  assert.throws(() => planJoin(rows, KEY("c"), Date.now()), { status: 410, code: "match_over" }, "a stranger is still too late");
});

await test("planJoin: no match, match too old, match full", () => {
  assert.throws(() => planJoin([], KEY("a"), Date.now()), { status: 404, code: "no_match" });
  assert.throws(() => planJoin([row("a", KEY("a"), MATCH_FRESH_MS + 1000)], KEY("b"), Date.now()), { status: 410, code: "match_over" });
  assert.deepEqual(planJoin([row("a", KEY("a"), MATCH_FRESH_MS - 5000)], KEY("b"), Date.now()), { question_count: 10 });
  const full = "abcdefgh".split("").map((c) => row(c, KEY(c)));
  assert.throws(() => planJoin(full, KEY("z"), Date.now()), { status: 409, code: "match_full" });
  assert.equal(planJoin(full, KEY("h"), Date.now()).existing.id, "h", "a full match still gives a member its own run back");
  assert.equal(MATCH_MAX_PLAYERS, 8, "the same cap as MAX_SIZE in api/match.js");
});

await test("holdsSeat: only the first eight rows keep a seat", () => {
  const rows = "abcdefghi".split("").map((c) => ({ id: c }));
  assert.ok(holdsSeat(rows, "h"));
  assert.ok(!holdsSeat(rows, "i"));
  assert.ok(!holdsSeat(rows, "zzz"));
});

/* ---- the API, against an in-memory database ---- */

const here = dirname(fileURLToPath(import.meta.url));
const facts = JSON.parse(readFileSync(join(here, "facts.json"), "utf8"));

const db = { runs: [], questions: [], leaderboard: [], migrated: true, tick: 0, inserts: [] };
const now = () => new Date(Date.now() + db.tick++).toISOString();

function fakeFetch(url, { method = "GET", body } = {}) {
  const u = new URL(url);
  const path = u.pathname.replace("/rest/v1/", "");
  const reply = (data, status = 200) => ({ ok: status < 300, status, text: async () => (data === null ? "" : JSON.stringify(data)) });
  const data = body === undefined ? undefined : JSON.parse(body);

  if (path === "mrtfacts_station_facts") return reply(facts.stations.map((s, id) => ({ id, ...s })));
  if (path === "mrtfacts_lines") return reply(facts.lines);
  if (path === "rpc/mrtfacts_prune") return reply(null);
  if (path === "rpc/mrtfacts_add_question") return reply(addQuestion(data));
  if (path === "rpc/mrtfacts_record_answer") return reply(recordAnswer(data));
  if (path === "rpc/mrtfacts_submit") return reply(submitRun(data));

  const table = path === "mrtfacts_runs" ? db.runs : path === "mrtfacts_questions" ? db.questions : null;
  if (!table) return reply({ message: "no such table" }, 404);
  if (!db.migrated && path === "mrtfacts_runs" && (u.search.includes("race_id") || (data && "race_id" in data))) {
    return reply({ message: "column race_id does not exist" }, 400);
  }

  const matches = (r) =>
    [...u.searchParams].every(([k, v]) => {
      if (!v.startsWith("eq.")) return true;
      if (["select", "order", "limit"].includes(k)) return true;
      return String(r[k] ?? "") === decodeURIComponent(v.slice(3));
    });

  if (method === "GET") {
    let rows = table.filter(matches);
    const order = u.searchParams.get("order") ?? "";
    if (order.startsWith("created_at")) rows = rows.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
    if (order.startsWith("position")) rows = rows.sort((a, b) => a.position - b.position);
    rows = rows.slice(0, Number(u.searchParams.get("limit") ?? 1000));
    const cols = (u.searchParams.get("select") ?? "*").split(/,(?![^(]*\))/);
    return reply(
      rows.map((r) => {
        const out = {};
        for (const c of cols) {
          const embed = c.match(/^run:mrtfacts_runs\((.+)\)$/);
          if (embed) out.run = Object.fromEntries(embed[1].split(",").map((f) => [f, db.runs.find((x) => x.id === r.run_id)?.[f]]));
          else out[c] = r[c];
        }
        return out;
      })
    );
  }
  if (method === "POST") {
    db.inserts.push(data);
    const run = { id: randomUUID(), answered: 0, correct: 0, score: 0, finished: false, submitted: false, race_id: null, ...data, created_at: now() };
    db.runs.push(run);
    return reply([run], 201);
  }
  if (method === "DELETE") {
    const gone = table.filter(matches);
    table.splice(0, table.length, ...table.filter((r) => !gone.includes(r)));
    return reply(null, 204);
  }
  return reply({ message: "unsupported" }, 400);
}
globalThis.fetch = async (url, init) => fakeFetch(url, init);

// The database's own rules, as in migrations/001 and 007.
function addQuestion(a) {
  const run = db.runs.find((r) => r.id === a.p_run_id);
  if (!run || run.client_key !== a.p_client_key) return [{ status: "not_found" }];
  if (run.finished) return [{ status: "finished" }];
  const pending = db.questions.find((q) => q.run_id === run.id && !q.answered);
  if (pending) return [{ status: "pending", question_id: pending.id, question_position: pending.position }];
  const count = db.questions.filter((q) => q.run_id === run.id).length;
  if (count >= run.question_count) return [{ status: "finished" }];
  const q = {
    id: randomUUID(), run_id: run.id, template: a.p_template, subject: a.p_subject, prompt: a.p_prompt, options: a.p_options,
    answer_index: a.p_answer_index, fact: a.p_fact, position: count + 1, answered: false, correct: null, chosen_index: null,
    points: 0, created_at: now(),
  };
  db.questions.push(q);
  return [{ status: "ok", question_id: q.id, question_position: q.position, created_at: q.created_at }];
}

function recordAnswer(a) {
  const q = db.questions.find((x) => x.id === a.p_question_id);
  const run = q && db.runs.find((r) => r.id === q.run_id);
  if (!q || run.client_key !== a.p_client_key) return [{ status: "not_found" }];
  const view = () => [{ status: "ok", run_score: run.score, run_correct: run.correct, answered: run.answered, question_count: run.question_count, finished: run.finished }];
  if (q.answered) return [{ ...view()[0], status: "already_answered" }];
  let correct = a.p_correct;
  let points = a.p_points;
  if (run.race_id && Date.parse(q.created_at) < Date.now() - 22000) {
    correct = false;
    points = 0;
  }
  Object.assign(q, { answered: true, correct, chosen_index: a.p_chosen, points, answered_at: now() });
  run.answered += 1;
  run.correct += correct ? 1 : 0;
  run.score += points;
  run.finished = run.answered >= run.question_count;
  return view();
}

function submitRun(a) {
  const run = db.runs.find((r) => r.id === a.p_run_id);
  if (!run) return [{ status: "not_found" }];
  if (!run.finished) return [{ status: "unfinished" }];
  if (run.submitted) return [{ status: "already_submitted" }];
  run.submitted = true;
  db.leaderboard.push({ run_id: run.id, name: a.p_name, score: run.score });
  return [{ status: "ok", best_score: run.score, rank: 1, total: run.score, games: 1, total_rank: 1 }];
}

// Calls an endpoint the way Vercel does.
async function call(handler, body) {
  const out = { status: 0, body: null };
  const res = {
    headersSent: false,
    setHeader() {},
    status(code) {
      out.status = code;
      return this;
    },
    json(value) {
      out.body = value;
      this.headersSent = true;
    },
  };
  await handler({ method: "POST", headers: {}, body }, res);
  return out;
}
const origError = console.error;
console.error = () => {}; // upstream failures are logged by the endpoint on purpose

await test("a solo run is as before, and works before migration 007", async () => {
  db.migrated = false;
  db.inserts = [];
  const r = await call(runNew, { client_key: KEY("s") });
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(r.body).sort(), ["question_count", "run_id"]);
  assert.ok(!("race_id" in db.inserts[0]), "a solo insert never names race_id");
  const q = await call(questionNew, { client_key: KEY("s"), run_id: r.body.run_id });
  assert.equal(q.status, 200, "and so are its questions");
  db.migrated = true;
});

await test("before migration 007 a host's ranked run fails, so the client falls back to unranked", async () => {
  db.migrated = false;
  const r = await call(runNew, { client_key: KEY("h"), race: true });
  assert.equal(r.status, 502);
  assert.equal(r.body.error, "upstream");
  db.migrated = true;
});

let match = null;
await test("a host opens a match: a normal run plus race_id", async () => {
  const r = await call(runNew, { client_key: KEY("h"), race: true });
  assert.equal(r.status, 200);
  assert.match(r.body.race_id, /^[0-9a-f-]{36}$/);
  assert.equal(db.runs.find((x) => x.id === r.body.run_id).race_id, r.body.race_id);
  match = { id: r.body.race_id, host: r.body.run_id, guests: {} };
});

await test("guests get runs of their own, and the same run again on a reload", async () => {
  for (const c of "abc") {
    const r = await call(runNew, { client_key: KEY(c), race_id: match.id });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.notEqual(r.body.run_id, match.host);
    assert.equal(db.runs.find((x) => x.id === r.body.run_id).client_key, KEY(c));
    match.guests[c] = r.body.run_id;
  }
  const again = await call(runNew, { client_key: KEY("b"), race_id: match.id });
  assert.equal(again.body.run_id, match.guests.b);
  assert.equal((await call(runNew, { client_key: KEY("h"), race_id: match.id })).body.run_id, match.host);
  assert.equal(db.runs.filter((r) => r.race_id === match.id).length, 4);
});

await test("bad shapes are refused", async () => {
  assert.equal((await call(runNew, { client_key: KEY("x"), race_id: "nope" })).status, 400);
  assert.equal((await call(runNew, { client_key: KEY("x"), race_id: randomUUID() })).body.error, "no_match");
  assert.equal((await call(runNew, { client_key: KEY("x"), race_id: match.id, race: true })).body.error, "bad_race");
  assert.equal((await call(runNew, { client_key: KEY("x"), race: "yes" })).body.error, "bad_race");
});

await test("a guest's questions are copies of the host's, one at a time, in order", async () => {
  const guest = { client_key: KEY("a"), run_id: match.guests.a, race_id: match.id };
  const early = await call(questionNew, guest);
  assert.equal(early.status, 409);
  assert.equal(early.body.error, "not_ready", "the host has not served question 1");

  const hostQ = await call(questionNew, { client_key: KEY("h"), run_id: match.host });
  assert.equal(hostQ.body.index, 1);
  const copy = await call(questionNew, guest);
  assert.equal(copy.status, 200, JSON.stringify(copy.body));
  assert.notEqual(copy.body.question_id, hostQ.body.question_id, "its own question row");
  assert.equal(copy.body.prompt, hostQ.body.prompt);
  assert.deepEqual(copy.body.options, hostQ.body.options);
  assert.equal(copy.body.index, 1);
  assert.ok(!("answer_index" in copy.body), "the answer never comes with the question");
  const hostRow = db.questions.find((q) => q.id === hostQ.body.question_id);
  const guestRow = db.questions.find((q) => q.id === copy.body.question_id);
  assert.equal(guestRow.answer_index, hostRow.answer_index);
  assert.equal(guestRow.fact, hostRow.fact);

  const same = await call(questionNew, guest);
  assert.equal(same.body.question_id, copy.body.question_id, "until answered, the same one comes back");
  // A guest cannot read the host's run or another match's.
  assert.equal((await call(questionNew, { client_key: KEY("h"), run_id: match.host, race_id: match.id })).body.question_id, hostQ.body.question_id, "the host's own run just gets its pending question");
  assert.equal((await call(questionNew, { client_key: KEY("c"), run_id: match.guests.a, race_id: match.id })).status, 404, "another key's run");
  match.q1 = { host: hostQ.body, a: copy.body };
});

await test("each player answers in its own run, with its own score", async () => {
  const q = match.q1;
  const right = db.questions.find((x) => x.id === q.a.question_id).answer_index;
  const hit = await call(questionAnswer, { client_key: KEY("a"), question_id: q.a.question_id, index: right });
  assert.equal(hit.body.correct, true);
  assert.ok(hit.body.points >= 100);
  const wrong = await call(questionAnswer, { client_key: KEY("h"), question_id: q.host.question_id, index: (right + 1) % 4 });
  assert.equal(wrong.body.correct, false);
  assert.equal(db.runs.find((r) => r.id === match.host).score, 0);
  assert.equal(db.runs.find((r) => r.id === match.guests.a).score, hit.body.points);
  assert.equal((await call(questionAnswer, { client_key: KEY("b"), question_id: q.a.question_id, index: 0 })).status, 404, "not another player's question");
});

await test("a miss can be recorded, and returns the answer like any answer", async () => {
  const hostQ = await call(questionNew, { client_key: KEY("h"), run_id: match.host });
  assert.equal(hostQ.body.index, 2);
  const copy = await call(questionNew, { client_key: KEY("b"), run_id: match.guests.b, race_id: match.id });
  assert.equal(copy.body.index, 1, "guest b never answered 1: it is still holding it");
  const skipped = await call(questionAnswer, { client_key: KEY("b"), question_id: copy.body.question_id, skip: true });
  assert.equal(skipped.status, 200);
  assert.equal(skipped.body.correct, false);
  assert.equal(skipped.body.points, 0);
  assert.equal(skipped.body.chosen_index, null);
  assert.ok(Number.isInteger(skipped.body.answer_index) && typeof skipped.body.fact === "string");
  const next = await call(questionNew, { client_key: KEY("b"), run_id: match.guests.b, race_id: match.id });
  assert.equal(next.body.index, 2);
  assert.equal((await call(questionNew, { client_key: KEY("a"), run_id: match.guests.a, race_id: randomUUID() })).status, 404, "a run that is not in that match");
  assert.equal((await call(questionAnswer, { client_key: KEY("b"), question_id: next.body.question_id, index: 9 })).status, 400);
});

await test("an answer long after the question was served is a miss in a match run", async () => {
  const q = await call(questionNew, { client_key: KEY("c"), run_id: match.guests.c, race_id: match.id });
  const row = db.questions.find((x) => x.id === q.body.question_id);
  row.created_at = new Date(Date.now() - 30000).toISOString();
  const r = await call(questionAnswer, { client_key: KEY("c"), question_id: q.body.question_id, index: row.answer_index });
  assert.equal(db.runs.find((x) => x.id === match.guests.c).score, 0, "the database scored it 0");
  assert.equal(r.status, 200);
});

await test("a whole match: every player finishes its own run and submits it", async () => {
  // Simplest honest finish: answer index 0 everywhere.
  const finish = async (key, runId, race) => {
    for (let i = 0; i < 12; i++) {
      const run = db.runs.find((r) => r.id === runId);
      if (run.finished) return;
      if (race && db.questions.filter((q) => q.run_id === match.host).length <= db.questions.filter((q) => q.run_id === runId).length) {
        await finish(KEY("h"), match.host);
      }
      const q = await call(questionNew, { client_key: key, run_id: runId, ...(race ? { race_id: race } : {}) });
      if (q.status !== 200) throw new Error(JSON.stringify(q.body));
      await call(questionAnswer, { client_key: key, question_id: q.body.question_id, index: 0 });
    }
  };
  await finish(KEY("h"), match.host);
  await finish(KEY("a"), match.guests.a, match.id);
  const hostRun = db.runs.find((r) => r.id === match.host);
  const guestRun = db.runs.find((r) => r.id === match.guests.a);
  assert.ok(hostRun.finished && guestRun.finished);
  // The same ten questions, in the same order.
  const prompts = (id) => db.questions.filter((q) => q.run_id === id).sort((x, y) => x.position - y.position).map((q) => q.prompt);
  assert.deepEqual(prompts(guestRun.id), prompts(hostRun.id));
  const h = await call(submit, { run_id: hostRun.id, name: "Host" });
  const g = await call(submit, { run_id: guestRun.id, name: "Ann" });
  assert.equal(h.status, 200);
  assert.equal(g.status, 200);
  assert.equal(db.leaderboard.length, 2, "two players, two leaderboard rows");
  assert.equal(db.leaderboard.find((l) => l.name === "Ann").score, guestRun.score);
  assert.equal((await call(submit, { run_id: match.guests.b, name: "Bo" })).status, 409, "an unfinished run cannot be submitted");
  // A finished guest run asks for nothing more.
  const over = await call(questionNew, { client_key: KEY("a"), run_id: guestRun.id, race_id: match.id });
  assert.equal(over.status, 409);
});

await test("eight players at most, and a seat lost in a tie is given back", async () => {
  const m = await call(runNew, { client_key: KEY("H"), race: true });
  const id = m.body.race_id;
  const guests = "ABCDEF"; // host + 6 = 7 seats
  for (const c of guests) assert.equal((await call(runNew, { client_key: KEY(c), race_id: id })).status, 200);
  assert.equal(db.runs.filter((r) => r.race_id === id).length, 7);
  // Two more at once: seven seats taken, one left.
  const [x, y] = await Promise.all([call(runNew, { client_key: KEY("x"), race_id: id }), call(runNew, { client_key: KEY("y"), race_id: id })]);
  assert.deepEqual([x.status, y.status].sort(), [200, 409].sort());
  const loser = x.status === 409 ? x : y;
  assert.equal(loser.body.error, "match_full");
  assert.equal(db.runs.filter((r) => r.race_id === id).length, 8, "the loser's row is gone, the cap is eight");
  assert.equal((await call(runNew, { client_key: KEY("z"), race_id: id })).status, 409);
  assert.equal((await call(runNew, { client_key: KEY("A"), race_id: id })).status, 200, "a member still gets its run back");
});

await test("a match cannot be joined more than ten minutes after the host's run", async () => {
  const h = await call(runNew, { client_key: KEY("o"), race: true });
  db.runs.find((r) => r.id === h.body.run_id).created_at = new Date(Date.now() - MATCH_FRESH_MS - 1000).toISOString();
  const r = await call(runNew, { client_key: KEY("p"), race_id: h.body.race_id });
  assert.equal(r.status, 410);
  assert.equal(r.body.error, "match_over");
});

/* ---- a reload: the same run, the same seat ---- */

await test("a repeat join returns the same run, with where it stands, and no second row", async () => {
  const h = await call(runNew, { client_key: KEY("R"), race: true });
  const id = h.body.race_id;
  const first = await call(runNew, { client_key: KEY("r"), race_id: id });
  assert.deepEqual([first.body.answered, first.body.run_score, first.body.finished], [0, 0, false]);
  const rows = () => db.runs.filter((r) => r.race_id === id).length;
  assert.equal(rows(), 2);

  // The guest answers question 1, then reloads and joins again.
  const hostQ = await call(questionNew, { client_key: KEY("R"), run_id: h.body.run_id });
  const copy = await call(questionNew, { client_key: KEY("r"), run_id: first.body.run_id, race_id: id });
  const right = db.questions.find((x) => x.id === copy.body.question_id).answer_index;
  const hit = await call(questionAnswer, { client_key: KEY("r"), question_id: copy.body.question_id, index: right });
  assert.ok(hit.body.points >= 100);
  const again = await call(runNew, { client_key: KEY("r"), race_id: id });
  assert.equal(again.status, 200);
  assert.equal(again.body.run_id, first.body.run_id, "the same run, not a duplicate");
  assert.equal(again.body.answered, 1, "the answered question stays as recorded");
  assert.equal(again.body.run_score, hit.body.points);
  assert.equal(rows(), 2, "no second row");
  // Joining many more times changes nothing.
  for (let i = 0; i < 3; i++) assert.equal((await call(runNew, { client_key: KEY("r"), race_id: id })).body.run_id, first.body.run_id);
  assert.equal(rows(), 2);
  // Questions it already answered are not served again: the next one is asked
  // for only when the host has served it.
  const next = await call(questionNew, { client_key: KEY("r"), run_id: first.body.run_id, race_id: id });
  assert.equal(next.status, 409);
  assert.equal(next.body.error, "not_ready");
  assert.ok(hostQ.body.question_id);
});

await test("a host's resume reuses its run: no new run, no new race, the same pending question", async () => {
  const h = await call(runNew, { client_key: KEY("T"), race: true });
  const id = h.body.race_id;
  const runs = db.runs.length;
  const q1 = await call(questionNew, { client_key: KEY("T"), run_id: h.body.run_id });
  // After a reload the host asks its own run, with the ids it kept.
  const resumed = await call(questionNew, { client_key: KEY("T"), run_id: h.body.run_id });
  assert.equal(resumed.body.question_id, q1.body.question_id, "the unanswered question comes back");
  assert.equal(resumed.body.index, 1);
  assert.equal(db.runs.length, runs, "no run was opened");
  assert.equal(db.runs.find((r) => r.id === h.body.run_id).race_id, id);
  // Answered before the reload: the next question is the one to resume at,
  // with the score so far on it.
  const right = db.questions.find((x) => x.id === q1.body.question_id).answer_index;
  const hit = await call(questionAnswer, { client_key: KEY("T"), question_id: q1.body.question_id, index: right });
  const q2 = await call(questionNew, { client_key: KEY("T"), run_id: h.body.run_id });
  assert.equal(q2.body.index, 2);
  assert.equal(q2.body.run_score, hit.body.points, "the score so far is read from the server");
  // Only its own key can resume it.
  assert.equal((await call(questionNew, { client_key: KEY("U"), run_id: h.body.run_id })).status, 404);
  // Run to the end: a finished run is reported, and its last answer reads back.
  let last = q2.body;
  for (let i = 2; i <= 10; i++) {
    const q = i === 2 ? q2.body : (await call(questionNew, { client_key: KEY("T"), run_id: h.body.run_id })).body;
    await call(questionAnswer, { client_key: KEY("T"), question_id: q.question_id, index: 0 });
    last = q;
  }
  const over = await call(questionNew, { client_key: KEY("T"), run_id: h.body.run_id });
  assert.equal(over.status, 409);
  assert.equal(over.body.error, "run_over", "the host shows the final standings");
  const score = db.runs.find((r) => r.id === h.body.run_id).score;
  const back = await call(questionAnswer, { client_key: KEY("T"), question_id: last.question_id, index: 0 });
  assert.equal(back.body.run_score, score, "the final score reads back from its last question");
  // An expired run is refused, and the client falls back to an unranked lobby.
  const old = await call(runNew, { client_key: KEY("V"), race: true });
  db.runs.find((r) => r.id === old.body.run_id).created_at = new Date(Date.now() - 61 * 60000).toISOString();
  const gone = await call(questionNew, { client_key: KEY("V"), run_id: old.body.run_id });
  assert.equal(gone.status, 410);
  assert.equal(gone.body.error, "run_expired");
});

await test("seats are not double counted: a full match takes every member back and nobody else", async () => {
  const h = await call(runNew, { client_key: KEY("F"), race: true });
  const id = h.body.race_id;
  const members = "abcdefg";
  for (const c of members) assert.equal((await call(runNew, { client_key: KEY(c), race_id: id })).status, 200);
  assert.equal(db.runs.filter((r) => r.race_id === id).length, 8, "the host and seven guests fill it");
  // Everyone reloads and joins again, twice: still eight rows, same runs.
  const before = db.runs.filter((r) => r.race_id === id).map((r) => r.id).sort();
  for (let round = 0; round < 2; round++) {
    for (const c of members) {
      const r = await call(runNew, { client_key: KEY(c), race_id: id });
      assert.equal(r.status, 200, `${c} came back`);
    }
  }
  assert.deepEqual(db.runs.filter((r) => r.race_id === id).map((r) => r.id).sort(), before, "no new rows, no row lost");
  assert.equal((await call(runNew, { client_key: KEY("q"), race_id: id })).body.error, "match_full", "a ninth is still refused");
  // Many tabs rejoining at once do not trip the tie rule on each other.
  const burst = await Promise.all(members.split("").map((c) => call(runNew, { client_key: KEY(c), race_id: id })));
  assert.ok(burst.every((r) => r.status === 200));
  assert.equal(db.runs.filter((r) => r.race_id === id).length, 8);
});

await test("a late answer is still a miss after a reload: the question keeps its own clock", async () => {
  const h = await call(runNew, { client_key: KEY("L"), race: true });
  const id = h.body.race_id;
  const mine = await call(runNew, { client_key: KEY("l"), race_id: id });
  await call(questionNew, { client_key: KEY("L"), run_id: h.body.run_id });
  const q = await call(questionNew, { client_key: KEY("l"), run_id: mine.body.run_id, race_id: id });
  // The page reloads, joins again and asks again 30 seconds later.
  db.questions.find((x) => x.id === q.body.question_id).created_at = new Date(Date.now() - 30000).toISOString();
  const rejoined = await call(runNew, { client_key: KEY("l"), race_id: id });
  assert.equal(rejoined.body.run_id, mine.body.run_id);
  const again = await call(questionNew, { client_key: KEY("l"), run_id: rejoined.body.run_id, race_id: id });
  assert.equal(again.body.question_id, q.body.question_id, "the same question, its clock not restarted");
  assert.ok(Date.now() - Date.parse(db.questions.find((x) => x.id === q.body.question_id).created_at) >= 29000, "served 30 s ago, as before the reload");
  const right = db.questions.find((x) => x.id === q.body.question_id).answer_index;
  const late = await call(questionAnswer, { client_key: KEY("l"), question_id: again.body.question_id, index: right });
  assert.equal(late.status, 200);
  assert.equal(db.runs.find((r) => r.id === mine.body.run_id).score, 0, "right answer, too late: a miss");
  assert.equal(db.questions.find((x) => x.id === q.body.question_id).correct, false);
});

console.error = origError;
if (!process.exitCode) console.log(`match ranked ok: ${passed} tests passed.`);
