// Play together, host side: the modal, the phone controller bridge and the
// party game. The pairing itself is js/p2p.js; the rules of what travels are
// in docs/pairing.md. Everything a phone sends is checked here.

import { api, clientKey } from "./api.js";
import { gameAction, gameView, onGameChange, resumeGame, suspendGame } from "./game.js";
import { Host, PROTOCOL_VERSION, generateCode, isValidCode, seatOf } from "./p2p.js";
import { MatchSearch, formatWait } from "./matchmaking.js";
import { freshMatch, freshReload, packReload, validRanked } from "./match-store.js";
import { chatLink, chatReceive, chatReset, chatSlow, initChat } from "./chat.js";
import { loadBannedIds, makeChatRelay, saveBannedIds } from "./chat-relay.js";
import { getSettings } from "./settings.js";
import { escapeHtml, hydrateIcons, openModal } from "./ui.js";

const CODE_KEY = "mrttrivia.hostCode";
const MODE_KEY = "mrttrivia.hostMode";
const RELOAD_KEY = "mrttrivia.hostReload"; // session: mode and code to host again after a reload
const PLAY_KEY = "mrttrivia.hostPlays"; // "0" when the host only shows the screen
const MODES = new Set(["controller", "party"]);

const SNAPSHOT_MS = 50;
const SILENCE_MS = 6000;
const MAX_PARTY = 8;
const TOTAL = 10;
const QUESTION_MS = 20000;
const REVEAL_MS = 12000;
const NAME_MAX = 20;
const GONE = new Set(["run_not_found", "run_over", "run_expired", "question_not_found"]);
const ACTIONS = new Set(["answer", "next", "again"]);

// Online matches are parties: everyone on their own device. The host's screen
// plays too, as one more player, so a match of N is the host and N - 1 phones
// and N is at most MAX_PARTY (and the same MAX_SIZE in api/match.js).
const MATCH_SIZES = [2, 3, 4, 5, 6, 7, 8];
const LOCAL_SEAT = "host-local";
const ONLINE_WAIT_MS = 30000;
const FOUND_MS = 2500;
export const MATCH_KEY = "mrttrivia.match"; // session storage, read by js/join.js
// A match is remembered for this tab so a reload can rejoin it (js/join.js
// reads the same key; js/match-store.js holds the 15 minute age limit).
const REOPEN_RETRY_MS = 2000;
const REOPEN_TRIES = 10;

const $ = (id) => document.getElementById(id);

const store = {
  get(key) {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch {
      // Private mode: the pairing works, a reload just starts a new one.
    }
  },
  remove(key) {
    try {
      localStorage.removeItem(key);
    } catch {
      // As above.
    }
  },
};

let host = null;
let mode = null; // "controller" | "party" while hosting
let code = null;
let status = { status: "idle" };
let retriedTaken = false;
let startError = "";
// Set while this screen hosts an online match again after a reload: { code }.
// It is an ordinary party on that code, started by hand.
let reopened = null;
let reopenTimer = null;
let reopenTries = 0;
let reopenedPlain = false; // an ordinary game reopened after a reload
let sameCodeResume = false; // hosting again on the code from before a reload
// The ranked game a reload interrupted, waiting for the code to be registered
// before it is picked up again (see resumeRanked).
let pendingResume = null;
// Does the host answer too, on this screen? Always in an online match. In a
// manual party it is the lobby toggle, and the host then takes one of the
// MAX_PARTY seats, so at most MAX_PARTY - 1 phones.
let hostPlays = true;

// An online match this screen hosts: { size, names, settings, started, timer }.
let online = null;
// The search that leads to one. state: idle | setup | searching | found | failed
let search = null;
const find = { state: "idle", waitedMs: 0, searching: 0, error: "", players: [], settings: {}, redirect: null };

/* ---- a match that survives a reload ---- */

// The stored match, or null when there is none, it is older than 15 minutes
// or it is malformed (and then it is dropped).
function readMatch() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(MATCH_KEY) ?? "null");
    const fresh = freshMatch(saved);
    if (fresh) return fresh;
    if (saved) sessionStorage.removeItem(MATCH_KEY);
  } catch {
    // No session storage, or not JSON.
  }
  return null;
}

function rememberMatch(data) {
  try {
    sessionStorage.setItem(MATCH_KEY, JSON.stringify({ ...data, at: Date.now() }));
  } catch {
    // A reload will not bring this match back.
  }
}

function forgetMatch() {
  try {
    sessionStorage.removeItem(MATCH_KEY);
  } catch {
    // Nothing to clear.
  }
}

// A ranked match's own state goes in the same record, so a reload can pick
// the game up where this host's run is: the match and run ids, the question
// on screen, and the party scores. Session storage of this tab only; none of
// it is sent anywhere.
function saveRanked() {
  if (!game.raceId || !game.runId) return;
  const saved = readMatch();
  if (saved?.role !== "host") return;
  const list = [...players.values()].slice(0, MAX_PARTY).map((p) => ({ seat: p.seat, name: p.name, score: p.score }));
  rememberMatch({
    ...saved,
    ranked: {
      race: game.raceId,
      run: game.runId,
      index: game.index,
      qid: game.question?.question_id ?? null,
      shownAt: game.shownAt,
      phase: game.phase,
      runScore: game.runScore,
      players: list,
    },
  });
}

function forgetRanked() {
  const saved = readMatch();
  if (saved?.role !== "host" || !saved.ranked) return;
  const { ranked, ...rest } = saved;
  rememberMatch(rest);
}

/* ---- the party ---- */

// Players by seat id: the guest's stable seat, or its peer id without one. A
// seat that comes back keeps its score.
const players = new Map();
const seatByPeer = new Map();
const hiddenIdBySeat = new Map(); // seat -> hidden player id; host only, never sent on

const game = freshGame();

// Live chat. The host cleans, rate limits and relays every message, so a
// guest cannot skip the filter for anyone else. A player's chat id is a
// counter, never its seat, which stays private. "h" is the host's own screen.
const HOST_CID = "h";
const chatRelay = makeChatRelay();
let nextCid = 1;

function freshGame() {
  return {
    phase: "lobby", // lobby | question | reveal | final
    token: 0, // bumped to drop the results of anything still in flight
    runId: null,
    raceId: null, // the ranked match this round is, or null: unranked
    runScore: 0, // this host's own run's score, as the server last said
    submit: { state: "idle", text: "" }, // this device's own score going on the board
    index: 0,
    question: null,
    shownAt: 0,
    closing: false,
    answer: null,
    fact: null,
    busy: false,
    error: "",
    retry: null,
    clock: null,
    advance: null,
    advanceAt: 0,
  };
}

function cleanName(value) {
  if (typeof value !== "string") return "";
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, "")
    .trim()
    .slice(0, NAME_MAX)
    .trim();
}

function seatFor(id, metadata) {
  return seatOf(metadata) ?? id;
}

function resetRound(player) {
  player.answered = false;
  player.chosen = null;
  player.at = 0;
  player.correct = null;
  player.points = null;
}

// hid: the hidden id from the guest's hello (never from the metadata).
function addPlayer(id, metadata, hid) {
  const seat = seatFor(id, metadata);
  if (hid) hiddenIdBySeat.set(seat, hid);
  let player = players.get(seat);
  const name = cleanName(metadata?.name);
  if (!player) {
    player = { seat, cid: `p${nextCid++}`, name: name || `Player ${players.size + 1}`, score: 0, connected: true, peer: id };
    resetRound(player);
    players.set(seat, player);
  } else {
    if (name) player.name = name;
    player.connected = true;
    player.peer = id;
  }
  seatByPeer.set(id, seat);
}

function localPlayer() {
  return mode === "party" && hostPlays ? players.get(LOCAL_SEAT) : undefined;
}

function addLocalPlayer() {
  if (players.has(LOCAL_SEAT)) return;
  const name = cleanName(getSettings().name ?? "");
  const me = { seat: LOCAL_SEAT, cid: HOST_CID, name: name || "Player", score: 0, connected: true, peer: null };
  resetRound(me);
  // First in the list, as the host is first to arrive.
  const rest = [...players.entries()];
  players.clear();
  players.set(LOCAL_SEAT, me);
  for (const [seat, player] of rest) players.set(seat, player);
}

function phoneCap() {
  return mode === "controller" ? 1 : hostPlays ? MAX_PARTY - 1 : MAX_PARTY;
}

// phones: the guests, without the host's own seat
function phonesConnected() {
  return connectedPlayers().filter((p) => p.seat !== LOCAL_SEAT);
}

function setHostPlays(on) {
  if (mode !== "party" || online || game.phase !== "lobby" || game.busy || on === hostPlays) return;
  // Eight phones already fill the party; the host cannot take a seat from one.
  if (on && host && host.links.size >= MAX_PARTY) return;
  hostPlays = on;
  store.set(PLAY_KEY, on ? "1" : "0");
  if (on) addLocalPlayer();
  else players.delete(LOCAL_SEAT);
  if (host) host.maxGuests = phoneCap();
  render();
  broadcast();
}

function shownName(player) {
  return player.seat === LOCAL_SEAT ? `${player.name} (you)` : player.name;
}

function playerOf(id) {
  return players.get(seatByPeer.get(id));
}

function connectedPlayers() {
  return [...players.values()].filter((p) => p.connected);
}

// Highest score first; the same score shares a rank. Join order breaks the tie
// in the list, since Map order is insertion order and sort is stable.
function standings() {
  const list = [...players.values()].sort((a, b) => b.score - a.score);
  let rank = 0;
  return list.map((player, i) => {
    if (i === 0 || player.score !== list[i - 1].score) rank = i + 1;
    return { player, rank };
  });
}

function pointsFor(seconds) {
  const speed = Math.max(0, Math.min(1, (20 - seconds) / 15));
  return 100 + Math.round(50 * speed);
}

function errorText(err) {
  if (err.code === "offline") return "No connection. Try again once you are back online.";
  if (err.status === 429) return err.message;
  if (GONE.has(err.code)) return "That game timed out. Try again for a fresh question.";
  return "The game server did not answer. Try again in a moment.";
}

// One step of the game that talks to the server. A failure shows a message and
// a retry button instead of leaving the screen stuck.
async function step(fn) {
  const token = game.token;
  game.busy = true;
  game.error = "";
  game.retry = () => step(fn);
  renderParty();
  try {
    await fn();
  } catch (err) {
    if (token !== game.token) return;
    // A run the server no longer has: the retry starts a new one.
    if (GONE.has(err.code)) {
      game.runId = null;
      // The old question went with the run; ask a new run for another.
      if (game.phase === "question") game.retry = () => step(fetchQuestion);
    }
    game.error = errorText(err);
  } finally {
    if (token === game.token) {
      game.busy = false;
      renderParty();
      broadcast();
    }
  }
}

async function fetchQuestion() {
  const token = game.token;
  if (!game.runId) {
    // The host's own run, kept apart from the solo game's stored one. An online
    // match opens a ranked one; if that fails for any reason but being offline
    // (the migration is not applied yet), the match is played unranked.
    let run;
    if (online || reopened?.ranked) {
      try {
        run = await api.newMatchRun();
      } catch (err) {
        if (err.code === "offline") throw err;
        run = null;
      }
      if (token !== game.token) return;
      game.raceId = run?.race_id ?? null;
      if (!run) run = await api.newRun();
    } else {
      run = await api.newRun();
    }
    if (token !== game.token) return;
    game.runId = run.run_id;
  }
  const q = await api.nextQuestion(game.runId);
  if (token !== game.token) return;
  // Retrying a question that was already showing keeps its number.
  game.index = game.phase === "question" ? game.index : game.index + 1;
  game.runScore = q.run_score ?? game.runScore;
  showQuestion(q);
}

// `elapsed`: how long the question has already been up, for one a reload
// brought back, so its clock is the one the server's runs are keeping.
function showQuestion(q, elapsed = 0) {
  game.question = q;
  game.phase = "question";
  game.closing = false;
  game.answer = null;
  game.fact = null;
  game.shownAt = Date.now() - elapsed;
  clearTimeout(game.advance);
  game.advance = null;
  for (const player of players.values()) resetRound(player);
  clearTimeout(game.clock);
  game.clock = setTimeout(closeQuestion, Math.max(0, QUESTION_MS - elapsed));
  restartClockBar();
  saveRanked();
  renderParty();
  broadcast();
}

function recordAnswer(player, index) {
  // The host's own tap on a ranked round is answered on the server at once, so
  // its own run's clock is the real one. settle() reads it back.
  if (game.raceId && player.seat === LOCAL_SEAT && game.question) {
    api.answer(game.question.question_id, index).catch(() => {
      // settle() asks again, and the answer is recorded then.
    });
  }
  player.answered = true;
  player.chosen = index;
  player.at = Date.now();
  renderParty();
  broadcast();
  if (connectedPlayers().every((p) => p.answered)) closeQuestion();
}

function closeQuestion() {
  if (game.phase !== "question" || game.closing) return;
  game.closing = true;
  clearTimeout(game.clock);
  game.clock = null;
  broadcast();
  step(settle);
}

// The server only tells us the right answer and its fact. We hand it the
// first answer that came in, or option 0 if nobody answered, and ignore the
// points it works out: a party is not a run on the leaderboard.
async function settle() {
  const token = game.token;
  const answered = [...players.values()].filter((p) => p.answered).sort((a, b) => a.at - b.at);
  let result;
  if (game.raceId) {
    // The host's own run: what it tapped (recorded already, so this reads it
    // back) or a miss. Its server points are not the party standings; each
    // player's leaderboard score is its own run's.
    const mine = localPlayer();
    const qid = game.question.question_id;
    result = mine?.answered ? await api.answer(qid, mine.chosen) : await api.skip(qid);
  } else {
    result = await api.answer(game.question.question_id, answered[0]?.chosen ?? 0);
  }
  if (token !== game.token) return;
  game.answer = result.answer_index;
  game.fact = typeof result.fact === "string" ? result.fact : "";
  if (game.raceId && Number.isFinite(result.run_score)) game.runScore = result.run_score;
  for (const player of players.values()) {
    const right = player.answered && player.chosen === game.answer;
    player.correct = player.answered ? right : null;
    player.points = right ? pointsFor((player.at - game.shownAt) / 1000) : 0;
    player.score += player.points;
  }
  game.phase = "reveal";
  game.advanceAt = Date.now() + REVEAL_MS;
  game.advance = setTimeout(advance, REVEAL_MS);
  saveRanked();
}

// The host's own run goes on the leaderboard under its saved name, like a solo
// game. The others add theirs from their own phones.
async function submitOwn(auto = false) {
  const name = getSettings().name;
  const s = game.submit;
  if (!game.raceId || !game.runId || s.state === "busy" || s.state === "done") return;
  if (!name) {
    s.text = "Save a leaderboard name in Settings first.";
    renderParty();
    return;
  }
  const token = game.token;
  s.state = "busy";
  s.text = auto ? `Adding as ${name}.` : "";
  renderParty();
  try {
    const r = await api.submit(game.runId, name);
    if (token !== game.token) return;
    s.state = "done";
    s.text = `Added as ${r.name}. Best score ${r.best_score}, ranked ${r.rank}. Total ${r.total}, ranked ${r.total_rank}.`;
  } catch (err) {
    if (token !== game.token) return;
    const final = err.status === 409 || err.status === 410;
    s.state = final ? "done" : "idle";
    s.text =
      err.code === "offline" ? "No connection. Try again once you are back online." : err.message || "That did not go through. Try again in a moment.";
  }
  renderParty();
}

function advance() {
  if (game.phase !== "reveal" || game.busy) return;
  clearTimeout(game.advance);
  game.advance = null;
  if (game.index >= TOTAL) {
    game.phase = "final";
    saveRanked();
    renderParty();
    broadcast();
    if (game.raceId && localPlayer() && getSettings().auto_submit && getSettings().name) submitOwn(true);
    return;
  }
  step(fetchQuestion);
}

/* ---- a ranked game a reload interrupted ---- */

// The host's own run is still on the server, so nothing is opened again: no
// new run, no new race. It asks that run for its question, which is the one
// left unanswered, or the next one if the host had answered it. A question
// that is the same one as before the reload keeps the time it had left, so
// the guests' own clocks (they started when each copied it) and the host's
// agree. The host's score is the run's, as the server reports it; the guests
// come back with the scores the host had stored, on the same seats.
async function resumeRanked(saved) {
  game.raceId = saved.race;
  game.runId = saved.run;
  game.index = saved.index;
  for (const p of saved.players) {
    if (p.seat === LOCAL_SEAT || players.has(p.seat)) continue;
    const player = { seat: p.seat, cid: `p${nextCid++}`, name: p.name || `Player ${players.size + 1}`, score: p.score, connected: false, peer: null };
    resetRound(player);
    players.set(p.seat, player);
  }
  renderParty();
  step(async () => {
    const token = game.token;
    let q;
    try {
      q = await api.nextQuestion(saved.run);
    } catch (err) {
      if (token !== game.token) return;
      if (err.code === "run_over") {
        await showFinalAgain(saved);
        return;
      }
      if (GONE.has(err.code)) {
        dropRanked();
        return;
      }
      throw err;
    }
    if (token !== game.token) return;
    const me = players.get(LOCAL_SEAT);
    if (me) me.score = q.run_score ?? me.score;
    game.runScore = q.run_score ?? 0;
    game.index = q.index;
    const same = q.question_id === saved.qid;
    showQuestion(q, same ? Math.max(0, Date.now() - saved.shownAt) : 0);
  });
}

// The host's run is over: its last answer was in before the reload. Show the
// final standings, with the host's score read back from the server.
async function showFinalAgain(saved) {
  const token = game.token;
  let score = saved.runScore;
  if (saved.qid) {
    try {
      // Already answered, so this only reads back what was recorded.
      score = (await api.answer(saved.qid, 0)).run_score ?? score;
    } catch {
      // The score as of the last answer this page saw.
    }
  }
  if (token !== game.token) return;
  const me = players.get(LOCAL_SEAT);
  if (me) me.score = score;
  game.runScore = score;
  game.index = TOTAL;
  game.phase = "final";
  saveRanked();
  renderParty();
  broadcast();
  if (localPlayer() && getSettings().auto_submit && getSettings().name) submitOwn(true);
}

// The host's run is gone (expired, or the server no longer has it): there is
// nothing to carry on, and the match cannot honestly stay ranked. It goes back
// to a lobby, labelled "Unranked", on the same code; Start plays a fresh game.
function dropRanked() {
  forgetRanked();
  if (reopened) {
    reopened.ranked = false;
    reopened.unranked = true;
  }
  resetGame();
  for (const player of players.values()) {
    player.score = 0;
    resetRound(player);
  }
  renderParty();
}

function beginGame() {
  if (game.busy || phonesConnected().length === 0) return;
  startRound();
}

function startRound() {
  resetGame();
  for (const player of players.values()) {
    player.score = 0;
    resetRound(player);
  }
  step(fetchQuestion);
}

// Back to a lobby with nothing in flight.
function resetGame() {
  clearTimeout(game.clock);
  clearTimeout(game.advance);
  const token = game.token + 1;
  Object.assign(game, freshGame(), { token });
  renderParty();
}

/* ---- what the phones are sent ---- */

function snapshotBase() {
  const live = game.phase === "question";
  const q = game.question;
  const inPlay = game.phase !== "lobby" && q;
  return {
    type: "state",
    t: Date.now(),
    mode: "party",
    race: game.raceId,
    phase: game.phase,
    q: inPlay ? q.question_id : null,
    index: inPlay ? game.index : 0,
    total: TOTAL,
    prompt: inPlay ? q.prompt : "",
    options: inPlay ? q.options : [],
    left: live ? Math.max(0, game.closing ? 0 : game.shownAt + QUESTION_MS - Date.now()) : 0,
    answer: game.phase === "reveal" || game.phase === "final" ? game.answer : null,
    fact: game.phase === "reveal" || game.phase === "final" ? game.fact : null,
  };
}

function partyState(base, rows, seat) {
  const mine = rows.find((row) => row.player.seat === seat);
  const you = mine?.player;
  return {
    ...base,
    players: rows.map(({ player }) => ({
      name: player.name,
      score: player.score,
      answered: player.answered,
      connected: player.connected,
      you: player.seat === seat,
    })),
    you: {
      name: you?.name ?? "",
      score: you?.score ?? 0,
      rank: mine?.rank ?? 0,
      chosen: you?.chosen ?? null,
      correct: you?.correct ?? null,
      points: you?.points ?? null,
    },
  };
}

function broadcast(only) {
  if (!host || host.links.size === 0) return;
  if (mode === "controller") {
    host.send({ type: "state", t: Date.now(), mode: "controller", ...gameView() }, only);
    return;
  }
  const base = snapshotBase();
  const rows = standings();
  for (const id of host.links.keys()) {
    if (only && id !== only) continue;
    host.send(partyState(base, rows, seatByPeer.get(id)), id);
  }
}

/* ---- what the phones send ---- */

function onMessage({ message, from }) {
  if (!host || !host.links.has(from)) return;
  switch (message.type) {
    case "hello":
      if (message.v !== PROTOCOL_VERSION) host.send({ type: "old" }, from);
      else broadcast(from);
      break;
    case "input":
      onInput(message, from);
      break;
    case "bye":
      onBye(from);
      break;
    case "chat":
      onChat(message, from);
      break;
    default:
      // ping is recorded by p2p.js; anything unknown is ignored.
      break;
  }
}

function validIndex(index, options) {
  return Number.isInteger(index) && index >= 0 && index < options.length;
}

function onInput(message, from) {
  if (typeof message.action !== "string" || !ACTIONS.has(message.action)) return;
  if (mode === "controller") {
    // Playing now: the seat stays theirs, even if their link drops for a bit.
    if (host) host.holdSeat = true;
    const view = gameView();
    if (message.action === "answer") {
      if (view.phase !== "question" || message.q !== view.q || !validIndex(message.index, view.options)) return;
      gameAction("answer", message.index);
    } else {
      gameAction(message.action);
    }
    return;
  }
  if (message.action !== "answer") return;
  const player = playerOf(from);
  const q = game.question;
  if (!player || !q || game.phase !== "question" || game.closing || player.answered) return;
  if (message.q !== q.question_id || !validIndex(message.index, q.options)) return;
  recordAnswer(player, message.index);
}

function onBye(from) {
  if (mode === "controller") {
    // One guest: a code they said goodbye to is spent.
    restartWithFreshCode();
    return;
  }
  removePlayer(playerOf(from), from);
}

// A guest that left for good or was removed: the seat is freed.
function removePlayer(player, from) {
  if (player) {
    players.delete(player.seat);
    chatRelay.forget(player.cid);
  }
  seatByPeer.delete(from);
  render();
  broadcast();
  if (game.phase === "question" && !game.closing && connectedPlayers().length && connectedPlayers().every((p) => p.answered)) {
    closeQuestion();
  }
}

/* ---- chat and removing a guest ---- */

function hostChatName() {
  return players.get(LOCAL_SEAT)?.name || cleanName(getSettings().name ?? "") || "Host";
}

// Everyone gets the cleaned text, the sender included. `mine` is true only for
// the copy that goes back to its own sender.
function deliverChat(message) {
  if (message.from === HOST_CID) chatReceive({ ...message, mine: true });
  else chatReceive(message);
  if (!host) return;
  for (const id of host.links.keys()) {
    host.send({ ...message, mine: playerOf(id)?.cid === message.from }, id);
  }
}

function onChat(message, from) {
  if (mode !== "party") return;
  const player = playerOf(from);
  if (!player || typeof message.text !== "string") return;
  const result = chatRelay.handle(player.cid, player.name, message.text);
  if (result.kind === "slow") host.send({ type: "chatSlow" }, from);
  else if (result.kind === "send") deliverChat(result.message);
}

function sendHostChat(text) {
  if (mode !== "party") return;
  const result = chatRelay.handle(HOST_CID, hostChatName(), text);
  if (result.kind === "slow") chatSlow();
  else if (result.kind === "send") deliverChat(result.message);
}

function kickPlayer(seat) {
  const player = players.get(seat);
  if (mode !== "party" || !host || !player || player.seat === LOCAL_SEAT) return;
  if (!window.confirm(`Remove ${player.name}?`)) return;
  const peer = player.peer;
  if (peer) host.kick(peer);
  // Also when the player is away and has no link to close.
  host.banIds([hiddenIdBySeat.get(seat)]);
  hiddenIdBySeat.delete(seat);
  saveBannedIds(sessionStore, host.bannedIds());
  removePlayer(player, peer);
}

function kickButton(p) {
  return p.seat === LOCAL_SEAT ? "" : `<button type="button" class="player-kick" data-kick="${escapeHtml(p.seat)}" aria-label="Remove ${escapeHtml(p.name)}">Remove</button>`;
}

function onKickClick(e) {
  const btn = e.target.closest("[data-kick]");
  if (btn) kickPlayer(btn.dataset.kick);
}

function onJoin({ detail: { id, metadata, hid } }) {
  if (mode === "party") addPlayer(id, metadata, hid);
  render();
  broadcast(id);
  if (online && !online.started && connectedPlayers().length >= online.size) startOnline();
}

function onLeave({ detail: { id } }) {
  if (mode === "party") {
    const player = playerOf(id);
    // A seat that came back on a new link is already tied to that one.
    if (player && player.peer === id) player.connected = false;
    seatByPeer.delete(id);
    // The open question may now be waiting on nobody.
    if (game.phase === "question" && !game.closing && connectedPlayers().length && connectedPlayers().every((p) => p.answered)) {
      closeQuestion();
    }
  }
  render();
  broadcast();
}

function onStatus({ detail }) {
  if (detail.taken && online) {
    failOnline("That match code was already in use. Search again.");
    return;
  }
  if (detail.taken && (reopened || sameCodeResume)) {
    // The broker may not have let go of the code from before the reload yet.
    retryReopen();
    return;
  }
  if (detail.taken && !retriedTaken) {
    // Another tab, or the broker not yet letting go of a code: one fresh try.
    retriedTaken = true;
    restartWithFreshCode();
    return;
  }
  if (detail.status === "waiting") {
    retriedTaken = false;
    reopenTries = 0;
  }
  status = detail;
  render();
  // The code is registered: pick the interrupted ranked game up, once.
  if (pendingResume && (detail.status === "waiting" || detail.status === "connected")) {
    const saved = pendingResume;
    pendingResume = null;
    resumeRanked(saved);
  }
}

/* ---- hosting ---- */

// Removed players' hidden ids live in session storage, so a reload that
// reopens the same code keeps refusing them. A new game or code starts clean.
const sessionStore = {
  get: (key) => {
    try {
      return sessionStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set: (key, value) => {
    try {
      sessionStorage.setItem(key, value);
    } catch {
      // The bans last until a reload.
    }
  },
  remove: (key) => {
    try {
      sessionStorage.removeItem(key);
    } catch {
      // Nothing to clear.
    }
  },
};

// sameCode: this start is a reload bringing back the same code.
async function startHosting(chosen, matched = null, resume = null, sameCode = false) {
  if (host || !MODES.has(chosen)) return;
  sameCodeResume = sameCode && !matched && !resume;
  reopenedPlain = sameCodeResume;
  clearFind();
  mode = chosen;
  startError = "";
  if (matched) {
    // An online match: its own code, kept apart from the stored personal one,
    // and not resumed by a reload. The host always plays in one.
    hostPlays = true;
    online = { size: matched.size, names: matched.names, settings: matched.settings, started: false, timer: null };
    code = matched.code;
    reopened = null;
    rememberMatch({ role: "host", code, size: matched.size, players: matched.names, settings: matched.settings });
  } else if (resume) {
    // The same match code after a reload: never the stored personal one, and
    // the host plays, as in every online match.
    hostPlays = true;
    code = resume.code;
    pendingResume = validRanked(resume.ranked, { total: TOTAL, maxPlayers: MAX_PARTY, cleanName });
    reopened = { code, settings: resume.settings ?? null, ranked: Boolean(pendingResume), unranked: false };
  } else {
    reopened = null;
    hostPlays = mode === "party" && store.get(PLAY_KEY) !== "0";
    store.set(MODE_KEY, mode);
    const stored = store.get(CODE_KEY);
    code = isValidCode(stored) ? stored : generateCode();
    store.set(CODE_KEY, code);
  }
  status = { status: "connecting" };

  if (mode === "party") {
    players.clear();
    seatByPeer.clear();
    hiddenIdBySeat.clear();
    resetGame();
    suspendGame();
    if (hostPlays) addLocalPlayer();
    if (online) {
      online.timer = setTimeout(onlineTimeout, ONLINE_WAIT_MS);
    }
  }

  chatReset();
  chatLink(mode === "party");
  const mine = new Host({ maxGuests: phoneCap(), silenceMs: SILENCE_MS });
  if (resume || sameCode) mine.banIds(loadBannedIds(sessionStore));
  else saveBannedIds(sessionStore, []);
  host = mine;
  // The party has room for a seat it already knows, or one more.
  mine.canSeat = (seat) => mode !== "party" || players.has(seat) || players.size < MAX_PARTY;
  mine.addEventListener("status", (e) => host === mine && onStatus(e));
  mine.addEventListener("message", (e) => host === mine && onMessage(e.detail));
  mine.addEventListener("join", (e) => host === mine && onJoin(e));
  mine.addEventListener("leave", (e) => host === mine && onLeave(e));
  render();

  try {
    await mine.start(code);
  } catch {
    if (host !== mine) return;
    startError = "Could not load pairing. Check your connection.";
    stopHosting();
  }
}

// Leaving on purpose: the guests hear it, then the links close.
function closeHost(old) {
  if (!old) return;
  if (old.links.size === 0) {
    old.close();
    return;
  }
  old.farewell({ type: "bye" });
  // A moment for the goodbyes to go out before the peer goes.
  setTimeout(() => old.close(), 500);
}

// Stop: the code stops working at once, and the card is the solo game again.
function stopHosting() {
  const was = mode;
  if (online) clearTimeout(online.timer);
  online = null;
  reopened = null;
  pendingResume = null;
  reopenTries = 0;
  clearTimeout(reopenTimer);
  forgetMatch();
  sessionStore.remove(RELOAD_KEY);
  reopenedPlain = false;
  saveBannedIds(sessionStore, []);
  const old = host;
  host = null;
  closeHost(old);
  mode = null;
  chatReset();
  status = { status: "idle" };
  retriedTaken = false;
  store.remove(MODE_KEY);
  if (was === "party") {
    resetGame();
    players.clear();
    seatByPeer.clear();
    resumeGame();
  }
  syncWakeLock();
  render();
}

function retryReopen() {
  if (reopenTries >= REOPEN_TRIES && !reopened) {
    // A plain room: the broker never let go, so give it a fresh code.
    restartWithFreshCode();
    return;
  }
  if (reopenTries >= REOPEN_TRIES) {
    startError = "Could not reopen that match. Its code is still in use.";
    stopHosting();
    return;
  }
  reopenTries += 1;
  const old = host;
  host = null;
  old?.close();
  status = { status: "connecting" };
  render();
  clearTimeout(reopenTimer);
  const again = mode;
  reopenTimer = setTimeout(() => {
    if (host || !again || mode !== again) return;
    if (reopened) {
      if (mode === "party") startHosting("party", null, { ...reopened, ranked: readMatch()?.ranked });
    } else startHosting(again, null, null, true);
  }, REOPEN_RETRY_MS);
}

// New code, and a code spent by a goodbye. Party seats are tied to the old
// code, so a party starts again from an empty lobby.
async function restartWithFreshCode() {
  const was = mode;
  if (!was || online) return;
  const old = host;
  host = null;
  closeHost(old);
  status = { status: "connecting" };
  chatReset();
  reopened = null;
  pendingResume = null;
  forgetMatch();
  sessionStore.remove(RELOAD_KEY);
  store.remove(CODE_KEY);
  if (was === "party") {
    resetGame();
    players.clear();
    seatByPeer.clear();
  }
  mode = null;
  await startHosting(was);
}

/* ---- online matches ---- */

function startOnline() {
  if (!online || online.started) return;
  online.started = true;
  clearTimeout(online.timer);
  beginGame();
  document.querySelector("[data-close-modal=togetherModal]")?.click();
}

// 30 s in: go with whoever arrived, if there is anyone besides the host.
function onlineTimeout() {
  if (!online || online.started) return;
  if (connectedPlayers().length >= 2) startOnline();
  else failOnline("Nobody joined the match.");
}

function failOnline(message) {
  stopHosting();
  find.state = "failed";
  find.error = message;
  render();
}

function hostSettings() {
  return { mode: "Party quiz", questions: TOTAL, seconds: QUESTION_MS / 1000 };
}

function settingsText(s) {
  const parts = [];
  if (typeof s?.mode === "string") parts.push(s.mode);
  if (Number.isFinite(s?.questions)) parts.push(`${s.questions} questions`);
  if (Number.isFinite(s?.seconds)) parts.push(`${s.seconds} s each`);
  return parts.join(", ");
}

function clearFind() {
  search?.cancel();
  search = null;
  clearTimeout(find.redirect);
  find.redirect = null;
  find.state = "idle";
  find.error = "";
}

function startSearch() {
  if (host || search) return;
  const size = Number($("findSize").value);
  if (!MATCH_SIZES.includes(size)) return;
  const name = cleanName(getSettings().name ?? "");
  const mine = new MatchSearch({ clientKey: clientKey(), size, code: generateCode(), name, settings: hostSettings() });
  search = mine;
  mine.addEventListener("status", ({ detail }) => {
    if (search !== mine) return;
    find.waitedMs = detail.waitedMs;
    find.searching = detail.searching;
    renderFind();
  });
  mine.addEventListener("matched", ({ detail }) => search === mine && onMatched(detail));
  mine.addEventListener("error", ({ detail }) => {
    if (search !== mine) return;
    search = null;
    find.state = "failed";
    find.error = detail.message;
    render();
  });
  find.state = "searching";
  find.waitedMs = 0;
  find.searching = 0;
  find.error = "";
  render();
  mine.start();
}

function onMatched(detail) {
  search = null;
  const names = detail.players.map((p) => p.name || "Player");
  if (detail.role === "host") {
    startHosting("party", { size: detail.size, names, settings: hostSettings(), code: detail.code });
    return;
  }
  find.state = "found";
  find.players = detail.players.map((p) => ({ name: p.name || "Player", host: p.host }));
  find.settings = detail.settings;
  render();
  // Joining still works without storage; a reload just will not rejoin.
  rememberMatch({ role: "guest", code: detail.code, players: find.players, settings: detail.settings, name: getSettings().name ?? "" });
  find.redirect = setTimeout(() => {
    location.href = `/join?id=${encodeURIComponent(detail.code)}&match=1`;
  }, FOUND_MS);
}

function renderFind() {
  const waiting = formatWait(find.waitedMs);
  $("findWait").textContent = `Searching for players… ${waiting}`;
  const n = find.searching;
  $("findOthers").textContent =
    n === 0 ? "Nobody else is searching yet. Stay here and a match forms as players arrive." : `${n} ${n === 1 ? "other is" : "others are"} searching.`;
}

/* ---- screen wake lock ---- */

let wakeLock = null;

// The big screen has to stay on while phones are playing. The browser lets go
// of the lock when the page is hidden, so it is asked for again on return.
async function syncWakeLock() {
  const want = Boolean(host) && host.links.size > 0;
  try {
    if (!want) {
      const held = wakeLock;
      wakeLock = null;
      await held?.release();
      return;
    }
    if (wakeLock || document.visibilityState !== "visible" || !navigator.wakeLock) return;
    const lock = await navigator.wakeLock.request("screen");
    wakeLock = lock;
    lock.addEventListener("release", () => {
      if (wakeLock === lock) wakeLock = null;
    });
  } catch {
    // Refused (battery saver, no support): the screen may dim, nothing breaks.
  }
}

/* ---- rendering ---- */

function guestCount() {
  return host ? host.links.size : 0;
}

function joinLink() {
  return `${location.origin}/join?id=${code}`;
}

let qrFor = null;
let qrSvgText = "";

function fillQr() {
  for (const el of document.querySelectorAll(".together-qr")) el.innerHTML = qrFor === joinLink() ? qrSvgText : "";
}

// The encoder is only needed once someone hosts, so it loads then.
async function loadQr() {
  const link = joinLink();
  if (qrFor === link) return;
  try {
    const { qrSvg } = await import("./qrcode.js");
    qrSvgText = qrSvg(link, { label: `QR code to join with code ${code}` });
    qrFor = link;
  } catch {
    qrSvgText = "";
    qrFor = link;
  }
  if (code && joinLink() === link) fillQr();
}

function renderJoin(el) {
  const key = `${code}`;
  if (el.dataset.code !== key) {
    el.dataset.code = key;
    el.innerHTML = `
      <p class="together-code" aria-label="Code ${escapeHtml([...code].join(" "))}">${escapeHtml(code)}</p>
      <p class="together-link">${escapeHtml(joinLink())}</p>
      <div class="together-qr"></div>`;
  }
  fillQr();
  loadQr();
}

function statusText() {
  if (startError) return startError;
  switch (status.status) {
    case "connecting":
      return "Connecting to the pairing service.";
    case "waiting":
      return mode === "party" ? "Waiting for phones. Scan the code or open the link." : "Waiting for a phone. Scan the code or open the link.";
    case "connected": {
      const n = guestCount();
      return mode === "party" ? `${n} ${n === 1 ? "phone" : "phones"} connected.` : "Phone connected.";
    }
    case "error":
      return status.message || "The connection failed.";
    default:
      return "";
  }
}

function reopenNote() {
  if (reopened) return reopenedText();
  return reopenedPlain ? `Reopened your game. Players can rejoin with code ${code}.` : "";
}

function reopenedText() {
  if (reopened.unranked) {
    return `Reopened your online match as an Unranked party: its ranked game had expired. Players can rejoin with code ${reopened.code}.`;
  }
  return `Reopened your online match: players can rejoin with code ${reopened.code}.`;
}

function playersHtml() {
  if (mode === "controller") {
    return guestCount() > 0
      ? `<li class="who-item on"><span class="who-name">Phone</span><span class="who-state">Connected</span></li>`
      : `<li class="who-item"><span class="who-name">Phone</span><span class="who-state">Not connected</span></li>`;
  }
  if (players.size === 0) return `<li class="who-item"><span class="who-name">No players yet</span></li>`;
  return [...players.values()]
    .map(
      (p) =>
        `<li class="who-item${p.connected ? " on" : ""}"><span class="who-name">${escapeHtml(shownName(p))}</span>` +
        `<span class="who-state">${p.connected ? "Connected" : "Away"}</span>${kickButton(p)}</li>`
    )
    .join("");
}

function canStart() {
  return mode === "party" && game.phase === "lobby" && !game.busy && phonesConnected().length > 0;
}

function renderModal() {
  const hosting = Boolean(mode);
  const finding = !hosting && find.state !== "idle";
  $("togetherChoose").classList.toggle("hidden", hosting || finding);
  $("togetherFind").classList.toggle("hidden", !finding);
  $("togetherHosting").classList.toggle("hidden", !hosting);
  if (finding) {
    $("findSetup").classList.toggle("hidden", find.state !== "setup");
    $("findSearching").classList.toggle("hidden", find.state !== "searching");
    $("findFound").classList.toggle("hidden", find.state !== "found");
    $("findFailed").classList.toggle("hidden", find.state !== "failed");
    $("findError").textContent = find.error;
    if (find.state === "searching") renderFind();
    if (find.state === "found") {
      $("findPlayers").innerHTML = find.players
        .map((p) => `<li class="who-item on"><span class="who-name">${escapeHtml(p.name)}</span><span class="who-state">${p.host ? "Host" : "Joining"}</span></li>`)
        .join("");
      const text = settingsText(find.settings);
      $("findOptions").textContent = text ? `Host's game: ${text}. Joining now…` : "Joining now…";
    }
  }
  const tag = $("togetherOnline");
  tag.classList.toggle("hidden", !online && !reopened && !reopenedPlain);
  $("togetherJoin").classList.toggle("hidden", Boolean(online));
  $("togetherNewBtn").classList.toggle("hidden", Boolean(online));
  if (online) {
    const text = settingsText(online.settings);
    tag.textContent = `Online match${text ? `: ${text}` : ""}. ${connectedPlayers().length} of ${online.size} here.`;
  } else if (reopened || reopenedPlain) {
    tag.textContent = reopenNote();
  }
  const hint = $("togetherHint");
  const text = startError || (!navigator.onLine ? "Pairing needs a connection, and you look offline." : "");
  hint.textContent = text;
  hint.hidden = !text || hosting;
  if (!hosting) return;
  if (!online) renderJoin($("togetherJoin"));
  const line = $("togetherStatus");
  line.textContent = statusText();
  line.classList.toggle("error", status.status === "error");
  $("togetherPlayers").innerHTML = playersHtml();
  const roleRow = $("togetherRole");
  roleRow.classList.toggle("hidden", !(mode === "party" && !online && game.phase === "lobby"));
  for (const btn of roleRow.querySelectorAll("[data-role]")) {
    const on = (btn.dataset.role === "play") === hostPlays;
    btn.classList.toggle("active", on);
    btn.setAttribute("aria-pressed", String(on));
    btn.disabled = btn.dataset.role === "play" && !hostPlays && guestCount() >= MAX_PARTY;
  }
  $("togetherStartBtn").classList.toggle("hidden", !(mode === "party" && game.phase === "lobby"));
  $("togetherStartBtn").disabled = !canStart();
}

function renderButton() {
  const btn = $("togetherBtn");
  const connected = guestCount() > 0;
  btn.classList.toggle("hosting", Boolean(mode));
  btn.classList.toggle("active", connected);
  btn.setAttribute(
    "aria-label",
    connected ? "Play together, phones connected" : mode ? "Play together, hosting" : "Play together"
  );
}

function restartClockBar() {
  const fill = $("partyClock").firstElementChild;
  fill.style.animation = "none";
  void fill.offsetWidth;
  fill.style.animation = "";
}

function show(id, visible) {
  $(id).classList.toggle("hidden", !visible);
}

function standingsHtml(withDelta) {
  return standings()
    .map(({ player, rank }) => {
      const delta = withDelta && player.points ? `<span class="standing-delta">+${player.points}</span>` : "";
      return (
        `<li class="standing${player.connected ? "" : " away"}"><span class="standing-rank">${rank}</span>` +
        `<span class="standing-name">${escapeHtml(shownName(player))}</span>${delta}` +
        `<span class="standing-score">${player.score}</span></li>`
      );
    })
    .join("");
}

function optionsHtml() {
  const reveal = game.phase === "reveal";
  const me = localPlayer();
  return game.question.options
    .map((option, i) => {
      const right = reveal && i === game.answer;
      if (me && !reveal) {
        const off = me.answered || game.closing || game.busy;
        return (
          `<button type="button" class="option${me.chosen === i ? " chosen" : ""}" data-pick="${i}"${off ? " disabled" : ""}>` +
          `<span class="option-key" aria-hidden="true">${i + 1}</span>` +
          `<span class="option-text">${escapeHtml(option)}</span><span class="option-mark" aria-hidden="true"></span></button>`
        );
      }
      return (
        `<div class="option static${right ? " right" : ""}"><span class="option-key" aria-hidden="true">${i + 1}</span>` +
        `<span class="option-text">${escapeHtml(option)}</span>` +
        `<span class="option-mark" aria-hidden="true"${right ? ' data-icon="check"' : ""}></span></div>`
      );
    })
    .join("");
}

function whoHtml() {
  if (game.phase === "lobby") return playersHtml();
  return [...players.values()]
    .map(
      (p) =>
        `<li class="who-item${p.answered ? " on" : ""}${p.connected ? "" : " away"}"><span class="who-name">${escapeHtml(shownName(p))}</span>` +
        `<span class="who-state">${p.answered ? "Answered" : p.connected ? "Thinking" : "Away"}</span>${kickButton(p)}</li>`
    )
    .join("");
}

function renderParty() {
  if (mode !== "party") return;
  const phase = game.phase;
  const lobby = phase === "lobby";
  const live = phase === "question";
  const reveal = phase === "reveal";
  const final = phase === "final";

  // An online match, or one a reload brought back while it was still ranked.
  const match = Boolean(online || (reopened && game.raceId));
  const rank = online && lobby ? "" : game.raceId ? " · Ranked" : " · Unranked";
  const tag = match ? `Online match${rank}` : reopened?.unranked ? "Party · Unranked" : "Party";
  $("partyProgress").textContent = lobby ? tag : final ? "Game over" : `${match ? `Online match${rank} · ` : ""}Question ${game.index} of ${TOTAL}`;
  $("partyTitle").textContent = lobby ? "Waiting for players" : final ? "Final standings" : game.question.prompt;
  show("partyReopen", lobby && Boolean(reopened || reopenedPlain));
  if (reopened || reopenedPlain) $("partyReopen").textContent = reopenNote();
  show("partyJoin", lobby && !online);
  if (lobby && !online) renderJoin($("partyJoin"));
  show("partyClock", live);
  show("partyOptions", live || reveal);
  if (live || reveal) {
    $("partyOptions").innerHTML = optionsHtml();
    hydrateIcons($("partyOptions"));
  }
  show("partyWho", lobby || live);
  $("partyWho").innerHTML = lobby || live ? whoHtml() : "";
  show("partyOutcome", reveal);
  if (reveal) $("partyFact").textContent = game.fact;
  show("partyStandings", reveal || final);
  $("partyStandings").innerHTML = reveal || final ? standingsHtml(reveal) : "";

  const message = $("partyMsg");
  message.textContent = game.error || (game.busy ? (game.closing ? "Checking the answer." : "Getting the question.") : "");
  message.classList.toggle("error", Boolean(game.error));

  const ownBoard = final && Boolean(game.raceId) && Boolean(localPlayer());
  show("partySubmit", ownBoard);
  if (ownBoard) {
    const s = game.submit;
    $("partySubmitBtn").disabled = s.state === "busy" || s.state === "done";
    $("partySubmitBtn").classList.toggle("hidden", s.state === "done");
    $("partySubmitMsg").textContent = s.text;
  }
  $("partyNote").textContent =
    (match && game.raceId) || (online && lobby)
      ? "Ranked: every player's own game can go on the leaderboard. Your standings here are for the match."
      : online && !lobby
        ? "Unranked this time: the leaderboard could not be reached for this match."
        : "Party games stay off the leaderboard.";
  show("partyStartBtn", lobby);
  $("partyStartBtn").disabled = !canStart();
  show("partyNextBtn", reveal);
  $("partyNextBtn").disabled = game.busy;
  $("partyNextLabel").textContent = game.index >= TOTAL ? "Final standings" : "Next question";
  show("partyRetryBtn", Boolean(game.error));
  show("partyAgainBtn", final);
  $("partyAgainBtn").disabled = game.busy;
  $("partyExitBtn").textContent = final ? "Back to solo game" : "Stop party";
  tickParty();
}

// The clock text and the countdown to the next question; once a second is
// plenty, and a hidden tab throttles it harder without harm.
let lastTick = "";
function tickParty() {
  if (mode !== "party") return;
  let text = "";
  if (game.phase === "question" && !game.closing) {
    text = `${Math.max(0, Math.ceil((game.shownAt + QUESTION_MS - Date.now()) / 1000))} s`;
  } else if (game.phase === "reveal" && !game.busy) {
    text = `Next in ${Math.max(0, Math.ceil((game.advanceAt - Date.now()) / 1000))} s`;
  }
  if (text !== lastTick) {
    lastTick = text;
    $("partyTimeLeft").textContent = text;
  }
}

function render() {
  renderButton();
  renderModal();
  renderParty();
  syncWakeLock();
}

/* ---- boot ---- */

function onPageHide() {
  // A reload is not a goodbye: the guests rejoin the same code.
  host?.send({ type: "host-reload" });
  // Kept for this tab's reload only when there is a guest or a game.
  if (host && mode && (guestCount() > 0 || (mode === "party" && game.phase !== "lobby"))) {
    sessionStore.set(RELOAD_KEY, packReload(mode, code));
  } else sessionStore.remove(RELOAD_KEY);
}

function onBeforeUnload(event) {
  if (guestCount() === 0) return;
  // Leaving drops every phone; ask first. Nothing is sent: a reload is not a
  // goodbye, and the phones reconnect to the same code.
  event.preventDefault();
  event.returnValue = "";
}

export function initHost() {
  $("togetherBtn").addEventListener("click", () => {
    render();
    openModal("togetherModal");
  });
  document.querySelectorAll("[data-host-mode]").forEach((btn) => {
    btn.addEventListener("click", () => startHosting(btn.dataset.hostMode));
  });
  $("findMatchBtn").addEventListener("click", () => {
    find.state = "setup";
    render();
  });
  $("findSize").innerHTML = MATCH_SIZES.map((n) => `<option value="${n}"${n === 4 ? " selected" : ""}>${n} players</option>`).join("");
  $("findStartBtn").addEventListener("click", startSearch);
  $("findAgainBtn").addEventListener("click", () => {
    find.state = "setup";
    find.error = "";
    render();
  });
  for (const id of ["findBackBtn", "findCancelBtn", "findDoneBtn"]) {
    $(id).addEventListener("click", () => {
      clearFind();
      render();
    });
  }
  // Closing the panel ends the search.
  new MutationObserver(() => {
    if ($("togetherModal").classList.contains("hidden") && find.state !== "idle") {
      clearFind();
      render();
    }
  }).observe($("togetherModal"), { attributes: true, attributeFilter: ["class"] });
  $("partyOptions").addEventListener("click", (e) => {
    const pick = e.target.closest("[data-pick]");
    const me = localPlayer();
    if (!pick || !me || game.phase !== "question" || game.closing || me.answered) return;
    recordAnswer(me, Number(pick.dataset.pick));
  });
  initChat(sendHostChat);
  $("togetherPlayers").addEventListener("click", onKickClick);
  $("partyWho").addEventListener("click", onKickClick);
  $("togetherRole").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-role]");
    if (btn && !btn.disabled) setHostPlays(btn.dataset.role === "play");
  });
  $("togetherNewBtn").addEventListener("click", restartWithFreshCode);
  $("togetherStopBtn").addEventListener("click", stopHosting);
  $("togetherStartBtn").addEventListener("click", () => {
    beginGame();
    document.querySelector("[data-close-modal=togetherModal]").click();
  });
  $("partyStartBtn").addEventListener("click", beginGame);
  $("partySubmitBtn").addEventListener("click", () => submitOwn());
  $("partyNextBtn").addEventListener("click", advance);
  $("partyRetryBtn").addEventListener("click", () => game.retry?.());
  $("partyAgainBtn").addEventListener("click", startRound);
  $("partyExitBtn").addEventListener("click", stopHosting);

  onGameChange(() => {
    if (mode === "controller") broadcast();
  });
  setInterval(() => {
    broadcast();
    tickParty();
  }, SNAPSHOT_MS);

  window.addEventListener("beforeunload", onBeforeUnload);
  window.addEventListener("pagehide", onPageHide);
  document.addEventListener("visibilitychange", syncWakeLock);
  window.addEventListener("online", renderModal);
  window.addEventListener("offline", renderModal);

  render();

  // A reload carries on hosting, in the same mode and on the same code. A party
  // comes back to its lobby: the game itself lived in this page.
  const match = readMatch();
  if (match?.role === "host" && isValidCode(match.code)) {
    // An online match reopens as an ordinary party on its own code.
    startHosting("party", null, match);
    return;
  }
  // An ordinary game: the same code again, from this tab's reload record.
  const again = freshReload(sessionStore.get(RELOAD_KEY));
  sessionStore.remove(RELOAD_KEY);
  if (again && isValidCode(again.code)) {
    store.set(CODE_KEY, again.code);
    startHosting(again.mode, null, null, true);
  }
}
