// The guest page of Play together: /join?id=CODE. Joins a host over a WebRTC
// data channel (js/p2p.js) and draws whatever snapshot the host sends.
// Protocol and storage keys: docs/pairing.md. Wiring: docs/STUN-p2p-spec.md
// and docs/CFTURN-p2p-spec.md.
//
// The host is authoritative. A tap sends an intention; it is shown as chosen
// at once but only shown as done when a snapshot says so.

import { COLOR_THEMES, applyColorTheme, applyMode, getStoredColorTheme, getStoredMode, getModePreference, initTheme } from "./theme.js";
import { hydrateIcons, openModal, closeModal, closeTopModal, escapeHtml } from "./ui.js";
import { initUpdateBar } from "./update-bar.js";
import { getSettings } from "./settings.js";
import { api } from "./api.js";
import { freshMatch } from "./match-store.js";
import { chatLink, chatReceive, chatReset, chatSlow, initChat } from "./chat.js";

const LAST_KEY = "mrttrivia.lastCode";
const SEAT_KEY = "mrttrivia.seat";
const NAME_KEY = "mrttrivia.guestName";
const RELAY_KEY = "mrttrivia.relayCode"; // session storage
const MATCH_KEY = "mrttrivia.match"; // session storage, set by js/host.js when a search finds a match
const MATCH_RETRY_EVERY_MS = 2000;
const MATCH_RETRY_FOR_MS = 20000;

const PREFETCH_AFTER_MS = 5000;
const STALE_AFTER_MS = 2000;
// No snapshot for this long reads as a host that is gone.
const HOST_GONE_MS = 6000;
// A lost host is rejoined with these waits (the last repeats), for this long.
const REJOIN_DELAYS = [1500, 3000, 5000];
const REJOIN_MS = 120000;
const REJOINING = "Host disconnected. Reconnecting.";
const PING_EVERY_MS = 1000;
const PENDING_TIMEOUT_MS = 3000;
const CLOCK_TOTAL_MS = 20000;
const SEAT_RE = /^[A-Za-z0-9_-]{8,40}$/;

const $ = (id) => document.getElementById(id);

/* ---- storage ---- */

function lsGet(key) {
  try {
    return localStorage.getItem(key) || "";
  } catch {
    return "";
  }
}
function lsSet(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Blocked storage: kept for this page view only.
  }
}
function lsRemove(key) {
  try {
    localStorage.removeItem(key);
  } catch {
    // As above.
  }
}

function getSeat() {
  const saved = lsGet(SEAT_KEY);
  if (SEAT_RE.test(saved)) return saved;
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  const seat = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  lsSet(SEAT_KEY, seat);
  return seat;
}

/* ---- the match this tab joined, kept so a reload rejoins it ---- */

// The stored match as a guest, or null: none, older than 15 minutes (then it
// is dropped), or the one this tab hosts.
function readMatch() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(MATCH_KEY) ?? "null");
    const fresh = freshMatch(saved, Date.now(), "guest");
    if (fresh) return fresh;
    // This tab's own host match is for index to reopen; anything else is stale.
    if (saved && saved.role !== "host") sessionStorage.removeItem(MATCH_KEY);
  } catch {
    // No session storage, or not JSON.
  }
  return null;
}

function forgetMatch() {
  try {
    sessionStorage.removeItem(MATCH_KEY);
  } catch {
    // Nothing to clear.
  }
}

/* ---- pairing library, loaded lazily so a failure is a message ---- */

let p2p = null;

async function loadP2p() {
  if (!p2p) p2p = await import("./p2p.js");
  return p2p;
}

/* ---- status line and views ---- */

// Set when this page was opened by a found match: { code, players, settings }.
let online = null;
let retryUntil = 0;
let retryTimer = null;
let rejoinUntil = 0; // Date.now() deadline while rejoining a lost host
let rejoinTries = 0;
let rejoinTimer = null;

// "form" | "waiting" | "live" | "problem"
let view = "form";

function setView(next, { relay = false } = {}) {
  view = next;
  $("joinForm").hidden = next !== "form";
  $("waitActions").hidden = next !== "waiting";
  $("problemActions").hidden = next !== "problem";
  $("live").hidden = next !== "live";
  $("relayBadge").hidden = !(next === "live" && relay);
  if (next !== "live") {
    $("staleNote").hidden = true;
    $("partyNote").hidden = true;
  }
  $("joinTitle").textContent = next === "live" ? (online ? "Online match" : "Playing together") : online ? "Online match" : "Join a game";
  $("onlineTag").hidden = !online;
  if (next !== "problem" && next !== "form") $("searchAgainLink").hidden = true;
}

function say(text, tone = "") {
  const line = $("statusLine");
  line.textContent = text;
  line.className = `status-line ${tone}`.trim();
}

const UNREACHABLE =
  "Could not reach the other device. Try joining the same wifi, or turn on a hotspot on one and join it from the other. Check the code is still the one on screen.";

function showForm(message = "", tone = "error") {
  stopLive();
  setView("form");
  say(message || offlineHint(), message ? tone : "");
}

function offlineHint() {
  return navigator.onLine === false ? "Joining needs a connection." : "";
}

function showProblem(message, { reconnect = false, reload = false } = {}) {
  stopLive();
  setView("problem");
  $("reconnectBtn").hidden = !reconnect;
  $("reloadBtn").hidden = !reload;
  say(message, "error");
  const first = reconnect ? $("reconnectBtn") : reload ? $("reloadBtn") : $("backBtn");
  first.focus();
}

/* ---- joining, per docs/CFTURN-p2p-spec.md "Guest wiring with the fallback" ---- */

let guest = null;
let code = "";
let mode = "direct"; // "direct" | "relay"
let prefetch = null;
let prefetchTimer = null;
let attemptToken = null; // identifies the attempt waiting on the relay fetch
let ended = ""; // "full" or "old": the host said so, so the close that follows is not a drop
let myName = "";

export async function join(input, { forceRelay = false, auto = false } = {}) {
  // A rejoin by the timer keeps its window; anything else starts fresh.
  if (!auto) {
    rejoinUntil = 0;
    rejoinTries = 0;
    clearTimeout(rejoinTimer);
  }
  let lib;
  try {
    lib = await loadP2p();
  } catch {
    showForm(navigator.onLine === false ? "Joining needs a connection." : "Could not load pairing. Check your connection.");
    return;
  }
  code = lib.normaliseCode(input);
  $("codeInput").value = code;
  if (!lib.isValidCode(code)) {
    showForm(`A code is ${lib.CODE_LENGTH} characters.`);
    $("codeInput").focus();
    return;
  }

  // Joining some other code: the remembered match no longer applies.
  const remembered = readMatch();
  if (remembered && lib.normaliseCode(remembered.code) !== code) forgetMatch();

  ended = "";
  myName = $("nameInput").value.trim().slice(0, 20);
  lsSet(NAME_KEY, myName);

  // Skip the direct attempt if this code needed the relay in this tab.
  let relayFirst = forceRelay;
  try {
    relayFirst ||= sessionStorage.getItem(RELAY_KEY) === code;
  } catch {
    // No session storage: direct first.
  }
  await attempt(relayFirst ? "relay" : "direct");
}

async function attempt(nextMode) {
  const lib = p2p;
  mode = nextMode;
  clearTimeout(prefetchTimer);
  guest?.close();
  guest = null;

  setView("waiting");
  say(rejoining() ? REJOINING : mode === "relay" ? "Trying another route..." : "Connecting...");

  let iceServers; // undefined means STUN only
  if (mode === "relay") {
    const mine = Symbol();
    attemptToken = mine;
    iceServers = await (prefetch || lib.getRelayIceServers());
    prefetch = null;
    if (attemptToken !== mine) return; // cancelled or replaced meanwhile
    if (!iceServers) {
      // Relay unavailable: the plain unreachable message.
      showProblem(UNREACHABLE, { reconnect: false });
      return;
    }
  } else {
    attemptToken = Symbol();
  }

  const g = new lib.Guest();
  guest = g;
  g.addEventListener("status", ({ detail }) => {
    if (g !== guest) return; // stale attempt
    onStatus(detail);
  });
  g.addEventListener("message", ({ detail: { message } }) => {
    if (g !== guest) return;
    onMessage(message);
  });

  try {
    await g.connect(code, { seat: getSeat(), name: myName }, {
      iceServers,
      timeoutMs: mode === "relay" ? lib.RELAY_TIMEOUT_MS : undefined,
    });
    if (g === guest) lsSet(LAST_KEY, code);
  } catch {
    if (g !== guest) return;
    showForm(navigator.onLine === false ? "Joining needs a connection." : "Could not load pairing. Check your connection.");
  }
}

function onStatus(detail) {
  const lib = p2p;

  // Warm the relay credentials while a slow direct attempt is still running.
  if (detail.status === "connecting" && mode === "direct") {
    clearTimeout(prefetchTimer);
    prefetchTimer = setTimeout(() => {
      if (mode === "direct" && guest?.status === "connecting") prefetch = lib.getRelayIceServers();
    }, PREFETCH_AFTER_MS);
  }

  // One retry, only for the direct attempt, and never shown in between.
  if (detail.status === "unreachable" && mode === "direct") {
    attempt("relay");
    return;
  }

  if (detail.status === "connected") {
    clearTimeout(prefetchTimer);
    try {
      if (mode === "relay") sessionStorage.setItem(RELAY_KEY, code);
      else sessionStorage.removeItem(RELAY_KEY);
    } catch {
      // Not remembered.
    }
  }

  renderStatus({ ...detail, relay: mode === "relay" });
}

function renderStatus(detail) {
  if (ended && (detail.status === "dropped" || detail.status === "unreachable")) return;
  switch (detail.status) {
    case "connecting":
      if (view !== "live") {
        setView("waiting");
        say(rejoining() ? REJOINING : detail.relay ? "Trying another route..." : "Connecting...");
      }
      break;
    case "connected":
      stopLive();
      startLive(Boolean(detail.relay));
      break;
    case "dropped":
      lostHost();
      break;
    case "unreachable":
      // Rejoining a lost host: the path was fine before, so try again.
      if (rejoining()) {
        waitToRejoin();
        break;
      }
      if (rejoinUntil) {
        rejoinUntil = 0;
        showProblem("Lost the connection to the host.", { reconnect: true });
        break;
      }
      if (online) forgetMatch();
      showProblem(UNREACHABLE);
      break;
    case "error":
      // Rejoining: nobody on that code is the host not registered again yet.
      if (detail.type === "peer-unavailable" && rejoinUntil) {
        if (rejoining()) waitToRejoin();
        else {
          rejoinUntil = 0;
          showProblem("Lost the connection to the host.", { reconnect: true });
        }
        break;
      }
      // The match's host may not have registered with the broker yet.
      if (online && detail.type === "peer-unavailable" && Date.now() < retryUntil) {
        setView("waiting");
        say("Match found. Waiting for the host…");
        clearTimeout(retryTimer);
        retryTimer = setTimeout(() => {
          if (online && view === "waiting") join(code);
        }, MATCH_RETRY_EVERY_MS);
        break;
      }
      showForm(detail.message || "The connection failed.");
      if (online) {
        $("searchAgainLink").hidden = false;
        // Not coming back on a reload: the match is gone.
        forgetMatch();
      }
      if (detail.type === "peer-unavailable") $("codeInput").focus();
      break;
    default:
      // idle: this page closed it on purpose.
      break;
  }
}

const rejoining = () => rejoinUntil > 0 && Date.now() < rejoinUntil;

// The host is gone, reloading or silent: hang up the dead link and keep
// rejoining the same code for a while.
function lostHost() {
  if (ended || !code) return;
  const g = guest;
  guest = null;
  g?.close();
  stopLive();
  rejoinUntil ||= Date.now() + REJOIN_MS;
  if (!rejoining()) {
    rejoinUntil = 0;
    showProblem("Lost the connection to the host.", { reconnect: true });
    return;
  }
  waitToRejoin();
}

function waitToRejoin() {
  setView("waiting");
  say(REJOINING);
  const wait = REJOIN_DELAYS[Math.min(rejoinTries, REJOIN_DELAYS.length - 1)];
  rejoinTries += 1;
  clearTimeout(rejoinTimer);
  rejoinTimer = setTimeout(() => {
    if (rejoining() && !ended && view === "waiting") join(code, { auto: true });
  }, wait);
}

function onMessage(message) {
  if (!message || typeof message !== "object") return;
  lastHeard = Date.now();
  clearStale();
  if (message.type === "state") {
    rejoinUntil = 0;
    rejoinTries = 0;
    applySnapshot(message);
  } else if (message.type === "host-reload") {
    lostHost();
  } else if (message.type === "bye") {
    onKicked("The host left the game.");
  } else if (message.type === "chat") {
    if (typeof message.text === "string" && typeof message.from === "string") {
      chatReceive({ from: message.from, name: message.name, text: message.text, mine: message.mine === true });
    }
  } else if (message.type === "chatSlow") {
    chatSlow();
  } else if (message.type === "kicked") {
    onKicked();
  } else if (message.type === "full") {
    ended = "full";
    clearTimeout(rejoinTimer);
    rejoinUntil = 0;
    guest?.close();
    guest = null;
    showForm("This game is full.");
  } else if (message.type === "old") {
    ended = "old";
    guest?.close();
    showProblem("This page is out of date. Reload to join.", { reload: true });
  }
}

// The host removed this device: no resume, no retry, and a plain message.
function onKicked(text = "The host removed you from the game.") {
  ended = "kicked";
  clearTimeout(retryTimer);
  clearTimeout(rejoinTimer);
  retryUntil = 0;
  rejoinUntil = 0;
  guest?.close();
  guest = null;
  lsRemove(LAST_KEY);
  forgetMatch();
  try {
    sessionStorage.removeItem(RELAY_KEY);
  } catch {
    // Nothing to clear.
  }
  online = null;
  chatReset();
  showForm(text);
}

function leave() {
  rk = freshRank();
  chatReset();
  forgetMatch();
  online = null;
  clearTimeout(retryTimer);
  clearTimeout(rejoinTimer);
  retryUntil = 0;
  rejoinUntil = 0;
  const g = guest;
  guest = null;
  clearTimeout(prefetchTimer);
  attemptToken = null;
  g?.leave();
  lsRemove(LAST_KEY);
  try {
    sessionStorage.removeItem(RELAY_KEY);
  } catch {
    // Nothing to clear.
  }
  showForm();
  $("codeInput").value = "";
  $("codeInput").focus();
}

// Back out of an attempt that has not connected, or leave the problem screen.
function cancel() {
  clearTimeout(retryTimer);
  clearTimeout(rejoinTimer);
  retryUntil = 0;
  rejoinUntil = 0;
  attemptToken = null;
  clearTimeout(prefetchTimer);
  guest?.close();
  guest = null;
  showForm();
  $("codeInput").focus();
}

/* ---- live: heartbeat, wake lock, snapshots ---- */

let pingTimer = null;
let staleTimer = null;
let lastHeard = 0;
let wakeLock = null;
let snapshot = null; // the latest valid snapshot
let pending = null; // { q, index, at }: tapped, not yet confirmed
let pendingTimer = null;
let renderedKey = "";
let clockDeadline = 0;
let clockLoop = 0; // id of the running animation loop; 0 when stopped

function startLive(relay) {
  setView("live", { relay });
  say("");
  snapshot = null;
  pending = null;
  renderedKey = "";
  lastHeard = Date.now();
  $("screen").innerHTML = `<p class="quiet">Waiting for the host...</p>`;

  clearInterval(pingTimer);
  pingTimer = setInterval(() => guest?.send({ type: "ping" }), PING_EVERY_MS);
  clearInterval(staleTimer);
  staleTimer = setInterval(checkStale, 500);
  requestWakeLock();
  $("joinTitle").focus();
}

function stopLive() {
  chatLink(false);
  clearInterval(pingTimer);
  clearInterval(staleTimer);
  clearTimeout(pendingTimer);
  pingTimer = staleTimer = pendingTimer = null;
  clockLoop = 0;
  snapshot = null;
  pending = null;
  releaseWakeLock();
}

function checkStale() {
  if (view !== "live") return;
  if (Date.now() - lastHeard > HOST_GONE_MS) {
    lostHost();
    return;
  }
  $("staleNote").hidden = Date.now() - lastHeard < STALE_AFTER_MS;
}
function clearStale() {
  $("staleNote").hidden = true;
}

async function requestWakeLock() {
  try {
    if (!("wakeLock" in navigator) || wakeLock || document.visibilityState !== "visible") return;
    const lock = await navigator.wakeLock.request("screen");
    wakeLock = lock;
    lock.addEventListener("release", () => {
      if (wakeLock === lock) wakeLock = null;
    });
    if (view !== "live") releaseWakeLock();
  } catch {
    // Refused or unsupported: the screen may dim, nothing else.
  }
}
function releaseWakeLock() {
  const lock = wakeLock;
  wakeLock = null;
  try {
    lock?.release();
  } catch {
    // Already released.
  }
}

/* ---- ranked online matches ----
   The host serves each question from its own run; this device asks the server
   for the same question in a run of its own, answers it there when the player
   taps, and records a miss when the host reveals an unanswered one. The score
   that can go on the leaderboard is this run's, never anything the host says. */

const RACE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function freshRank() {
  return { race: null, runId: null, done: 0, joining: null, failed: false, cur: null, submit: { state: "idle", text: "" } };
}
let rk = freshRank();

function rankFailed(r) {
  r.failed = true;
  if (r === rk) rerender();
}

// Called with every valid party snapshot.
function trackRanked(s) {
  if (s.race !== rk.race) {
    rk = freshRank();
    rk.race = s.race;
    if (s.race) rk.joining = joinRanked(rk);
  }
  const r = rk;
  if (!r.race || r.failed) return;
  const inPlay = s.phase === "question" || s.phase === "reveal" || s.phase === "final";
  if (inPlay && s.q != null && r.cur?.q !== s.q) startRankedQuestion(r, s.q, s.index);
  if ((s.phase === "reveal" || s.phase === "final") && r.cur?.q === s.q) settleRanked(r);
}

async function joinRanked(r) {
  try {
    // The same run again after a reload (same client_key), with how far it got.
    const run = await api.joinMatchRun(r.race);
    r.runId = run.run_id;
    r.done = Number.isInteger(run.answered) ? run.answered : 0;
  } catch {
    // Full, too late, or the leaderboard not set up: played unranked.
    rankFailed(r);
  }
}

// This run's copy of the host's question number `index`. Questions this run
// was left holding from before a reload are given up as misses; one it already
// answered (r.done, from the join) is left as recorded.
function startRankedQuestion(r, q, index) {
  const cur = { q, id: null, answered: false, answering: null, settled: false, done: null, ready: null };
  r.cur = cur;
  cur.ready = (async () => {
    await r.joining;
    if (r.failed || !r.runId) return null;
    // Answered before a reload: it stays as recorded. Asking for the next
    // question now would start its clock early, so leave it be.
    if (r.done >= index) {
      cur.answered = true;
      return null;
    }
    for (let tries = 0; tries < 8 && !r.failed; tries++) {
      try {
        const view = await api.nextQuestion(r.runId, r.race);
        if (view.index < index) {
          await api.skip(view.question_id);
          continue;
        }
        if (view.index > index) break;
        cur.id = view.question_id;
        return cur.id;
      } catch (err) {
        if (err.code === "not_ready" || err.code === "offline" || err.status >= 500) await sleep(700);
        else break;
      }
    }
    rankFailed(r);
    return null;
  })();
}

function rankedTap(index) {
  const r = rk;
  const cur = r.cur;
  if (!r.race || r.failed || !cur || cur.q !== snapshot?.q || cur.answered) return;
  cur.answering = (async () => {
    const id = await cur.ready;
    if (!id) return;
    await api.answer(id, index);
    cur.answered = true;
  })().catch(() => {
    // Recorded as a miss at the reveal.
  });
}

function settleRanked(r) {
  const cur = r.cur;
  if (cur.settled) return;
  cur.settled = true;
  cur.done = (async () => {
    const id = await cur.ready;
    await cur.answering;
    if (!id || cur.answered) return;
    for (let tries = 0; tries < 4; tries++) {
      try {
        await api.skip(id);
        return;
      } catch (err) {
        if (err.status && err.status < 500) return;
        await sleep(1000);
      }
    }
  })();
}

async function submitRanked() {
  const r = rk;
  const s = r.submit;
  if (!r.race || r.failed || !r.runId || s.state === "busy" || s.state === "done") return;
  const name = (snapshot?.you.name || myName || "").trim();
  if (!name) return;
  s.state = "busy";
  s.text = "";
  rerender();
  await r.cur?.done;
  try {
    const res = await api.submit(r.runId, name);
    s.state = "done";
    s.text = `Added as ${res.name}. Best score ${res.best_score}, ranked ${res.rank}. Total ${res.total}, ranked ${res.total_rank}.`;
  } catch (err) {
    s.state = err.status === 409 || err.status === 410 ? "done" : "idle";
    s.text = err.code === "offline" ? "No connection. Try again once you are back online." : err.message || "That did not go through. Try again in a moment.";
  }
  rerender();
}

function rankedHtml(s) {
  if (!s.race) return "";
  if (rk.failed) return `<p class="quiet">Unranked: your game could not be recorded for the leaderboard.</p>`;
  if (!rk.runId) return "";
  const sub = rk.submit;
  return `${
    sub.state === "done"
      ? ""
      : `<button class="btn btn-primary pill big" type="button" data-act="submit"${sub.state === "busy" ? " disabled" : ""}><span>Add my score to the leaderboard</span></button>`
  }${sub.text ? `<p class="feedback" role="status">${escapeHtml(sub.text)}</p>` : ""}`;
}

/* ---- validating snapshots ---- */

const str = (v, max) => (typeof v === "string" ? v.slice(0, max) : "");
const int = (v, min, max, fallback = 0) =>
  Number.isInteger(v) && v >= min && v <= max ? v : fallback;
const intOrNull = (v, min, max) => (Number.isInteger(v) && v >= min && v <= max ? v : null);
// The open question's id: the server's question id (a UUID) or the host's
// own counter. Echoed back with an answer, never shown.
const qid = (v) =>
  typeof v === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(v) ? v : intOrNull(v, 0, 2 ** 31);

function cleanOptions(v) {
  if (!Array.isArray(v) || v.length > 4) return null;
  if (!v.every((o) => typeof o === "string")) return null;
  return v.map((o) => o.slice(0, 200));
}

const CONTROLLER_PHASES = ["loading", "question", "outcome", "result", "notice"];
const PARTY_PHASES = ["lobby", "question", "reveal", "final"];

function cleanController(m) {
  if (!CONTROLLER_PHASES.includes(m.phase)) return null;
  const options = cleanOptions(m.options) ?? (m.phase === "question" || m.phase === "outcome" ? null : []);
  if (!options) return null;
  let result = null;
  if (m.result && typeof m.result === "object") {
    result = {
      score: int(m.result.score, 0, 1e7),
      correct: int(m.result.correct, 0, 1000),
      total: int(m.result.total, 0, 1000),
    };
  }
  return {
    mode: "controller",
    phase: m.phase,
    q: qid(m.q),
    index: int(m.index, 0, 1000),
    total: int(m.total, 0, 1000),
    score: int(m.score, -1e7, 1e7),
    prompt: str(m.prompt, 600),
    options,
    chosen: intOrNull(m.chosen, 0, 3),
    answer: intOrNull(m.answer, 0, 3),
    correct: typeof m.correct === "boolean" ? m.correct : null,
    points: int(m.points, -1e6, 1e6),
    verdict: str(m.verdict, 300),
    fact: str(m.fact, 1200),
    finished: m.finished === true,
    notice: str(m.notice, 400),
    result,
  };
}

function cleanParty(m) {
  if (!PARTY_PHASES.includes(m.phase)) return null;
  if (!Array.isArray(m.players) || m.players.length > 8) return null;
  const players = [];
  for (const p of m.players) {
    if (!p || typeof p !== "object" || typeof p.name !== "string") return null;
    players.push({
      name: p.name.slice(0, 40),
      score: int(p.score, -1e7, 1e7),
      answered: p.answered === true,
      connected: p.connected !== false,
      you: p.you === true,
    });
  }
  const y = m.you && typeof m.you === "object" ? m.you : {};
  const options = cleanOptions(m.options) ?? [];
  return {
    mode: "party",
    race: typeof m.race === "string" && RACE_RE.test(m.race) ? m.race : null,
    phase: m.phase,
    q: qid(m.q),
    index: int(m.index, 0, 1000),
    total: int(m.total, 0, 1000),
    prompt: str(m.prompt, 600),
    options,
    left: int(m.left, 0, 60000),
    answer: intOrNull(m.answer, 0, 3),
    fact: str(m.fact, 1200),
    players,
    you: {
      name: str(y.name, 40),
      score: int(y.score, -1e7, 1e7),
      rank: int(y.rank, 0, 100),
      chosen: intOrNull(y.chosen, 0, 3),
      correct: typeof y.correct === "boolean" ? y.correct : null,
      points: int(y.points, -1e6, 1e6),
    },
  };
}

function cleanSnapshot(m) {
  if (m.mode === "controller") return cleanController(m);
  if (m.mode === "party") return cleanParty(m);
  return null;
}

function applySnapshot(m) {
  const s = cleanSnapshot(m);
  if (!s) return; // malformed: ignored
  if (view !== "live") return;

  if (s.mode === "party" && s.phase === "question") {
    clockDeadline = performance.now() + s.left;
  }
  // A new question, or the host answering for us, ends the wait.
  if (pending && (pending.q !== s.q || s.chosen != null || s.you?.chosen != null)) clearPending();

  // Chat is for parties and online matches, not the single phone controller.
  if (s.mode === "party") {
    chatLink(true);
    trackRanked(s);
  }
  const prev = snapshot;
  snapshot = s;
  const key = JSON.stringify({ s: { ...s, left: 0 }, p: pending && pending.index, r: [rk.failed, rk.runId, rk.submit] });
  if (key === renderedKey) return;
  renderedKey = key;
  render(s, prev);
}

function clearPending() {
  pending = null;
  clearTimeout(pendingTimer);
}

function rerender() {
  if (!snapshot) return;
  renderedKey = "";
  render(snapshot, snapshot);
}

/* ---- rendering ---- */

function optionsHtml(s, { chosen, right, locked }) {
  return s.options
    .map((text, i) => {
      const isRight = right != null && i === right;
      const isWrong = right != null && chosen === i && chosen !== right;
      const cls = ["option"];
      if (isRight) cls.push("right");
      else if (isWrong) cls.push("wrong");
      else if (chosen === i) cls.push("chosen");
      const mark = isRight ? "check" : isWrong ? "cross" : "";
      const label = isRight ? `${text}, the right answer` : isWrong ? `${text}, your answer` : text;
      return `<button class="${cls.join(" ")}" type="button" data-index="${i}" aria-label="${escapeHtml(label)}"${locked ? " disabled" : ""}${chosen === i ? ' aria-pressed="true"' : ""}>
        <span class="option-key" aria-hidden="true">${i + 1}</span>
        <span class="option-text">${escapeHtml(text)}</span>
        <span class="option-mark" aria-hidden="true"${mark ? ` data-icon="${mark}"` : ""}></span>
      </button>`;
    })
    .join("");
}

function render(s, prev) {
  const screen = $("screen");
  const newQuestion = !prev || prev.mode !== s.mode || prev.phase !== s.phase || prev.q !== s.q;
  $("partyNote").hidden = s.mode !== "party" || !(s.phase === "lobby" || s.phase === "final");
  $("partyNote").textContent = online
    ? "Online matches are ranked: your own game can go on the leaderboard."
    : "Party games stay off the leaderboard.";
  if (online && s.mode === "party") {
    $("onlineTag").textContent =
      s.phase === "lobby" ? "Online match" : s.race && !rk.failed ? "Online match · Ranked" : "Online match · Unranked";
  }
  clockLoop = 0;

  screen.innerHTML = s.mode === "controller" ? controllerHtml(s) : partyHtml(s);
  hydrateIcons(screen);

  if (s.mode === "party" && s.phase === "question") startClock();

  if (newQuestion) {
    const target = screen.querySelector("[data-focus]");
    target?.focus({ preventScroll: false });
  }
}

function controllerHtml(s) {
  switch (s.phase) {
    case "question":
    case "outcome": {
      const answered = s.phase === "outcome" && s.answer != null;
      const chosen = s.chosen ?? (pending && pending.q === s.q ? pending.index : null);
      const head = `
        <p class="round-meta"><span>Question ${s.index} of ${s.total}</span><span class="score"><span>${s.score}</span> points</span></p>
        <h2 class="prompt" tabindex="-1" data-focus>${escapeHtml(s.prompt)}</h2>
        <div class="options" role="group" aria-label="Answers">${optionsHtml(s, {
          chosen,
          right: answered ? s.answer : null,
          locked: answered || chosen != null,
        })}</div>`;
      if (!answered) return head + (chosen != null ? `<p class="feedback">Sending your answer...</p>` : "");
      const verdict =
        s.verdict ||
        (s.correct ? `Right! +${s.points} points.` : `Not quite. The answer is ${s.options[s.answer] ?? ""}.`);
      return `${head}
        <div class="outcome">
          <p class="verdict ${s.correct ? "ok" : "miss"}">${escapeHtml(verdict)}</p>
          ${s.fact ? `<p class="fact">${escapeHtml(s.fact)}</p>` : ""}
        </div>
        <button class="btn btn-primary pill big next" type="button" data-act="next">
          <span>${s.finished ? "See your score" : "Next question"}</span><span data-icon="send"></span>
        </button>`;
    }
    case "result": {
      const r = s.result ?? { score: s.score, correct: 0, total: s.total };
      return `
        <h2 class="result-title" tabindex="-1" data-focus>Game over</h2>
        <p class="result-score">${r.score} points</p>
        <p class="result-correct">${r.correct} of ${r.total} right</p>
        <button class="btn btn-primary pill big" type="button" data-act="again">
          <span data-icon="refresh"></span><span>Play again</span>
        </button>`;
    }
    case "notice":
      return `<p class="notice-text" tabindex="-1" data-focus>${escapeHtml(s.notice || "Waiting for the host.")}</p>`;
    default:
      return `<p class="quiet">Waiting for the host...</p>`;
  }
}

function partyHtml(s) {
  const youName = s.you.name || "You";
  switch (s.phase) {
    case "lobby":
      return `
        <h2 class="prompt" tabindex="-1" data-focus>You are ${escapeHtml(youName)}</h2>
        ${playersHtml(s, false)}
        <p class="quiet">Waiting for the host to start</p>`;
    case "question": {
      const chosen = s.you.chosen ?? (pending && pending.q === s.q ? pending.index : null);
      return `
        <p class="round-meta"><span>Question ${s.index} of ${s.total}</span><span class="score"><span>${s.you.score}</span> points</span></p>
        <div class="clock" aria-hidden="true"><span class="clock-fill" id="clockFill"></span></div>
        <h2 class="prompt" tabindex="-1" data-focus>${escapeHtml(s.prompt)}</h2>
        <div class="options" role="group" aria-label="Answers">${optionsHtml(s, {
          chosen,
          right: null,
          locked: chosen != null,
        })}</div>
        ${chosen != null ? `<p class="feedback">Answer in, waiting for the others.</p>` : ""}`;
    }
    case "reveal": {
      const y = s.you;
      const text =
        y.chosen == null
          ? "No answer in time."
          : y.correct
            ? `Right! +${y.points} points.`
            : "Not quite.";
      return `
        <p class="round-meta"><span>Question ${s.index} of ${s.total}</span><span class="score"><span>${y.score}</span> points</span></p>
        <h2 class="prompt" tabindex="-1" data-focus>${escapeHtml(s.prompt)}</h2>
        <div class="options" role="group" aria-label="Answers">${optionsHtml(s, {
          chosen: y.chosen,
          right: s.answer,
          locked: true,
        })}</div>
        <div class="outcome">
          <p class="verdict ${y.correct ? "ok" : "miss"}">${escapeHtml(text)}</p>
          ${s.fact ? `<p class="fact">${escapeHtml(s.fact)}</p>` : ""}
          <p class="fact">${y.rank ? `You are ${ordinal(y.rank)} with ${y.score} points.` : `You have ${y.score} points.`}</p>
        </div>
        <p class="quiet">Waiting for the host</p>`;
    }
    default:
      return `
        <h2 class="result-title" tabindex="-1" data-focus>Final standings</h2>
        ${playersHtml(s, true)}
        ${rankedHtml(s)}
        <p class="quiet">Waiting for the host to start another game</p>`;
  }
}

function playersHtml(s, ranked) {
  if (!s.players.length) return "";
  const rows = s.players
    .map(
      (p, i) => `<li class="player${p.you ? " you" : ""}${p.connected ? "" : " away"}">
        ${ranked ? `<span class="rank">${i + 1}</span>` : ""}
        <span class="player-name">${escapeHtml(p.name || "Player")}${p.you ? ' <span class="chip">you</span>' : ""}</span>
        ${ranked ? `<span class="player-score">${p.score}</span>` : ""}
      </li>`
    )
    .join("");
  return `<ol class="players" aria-label="${ranked ? "Standings" : "Players"}">${rows}</ol>`;
}

function ordinal(n) {
  const v = n % 100;
  if (v >= 11 && v <= 13) return `${n}th`;
  return `${n}${{ 1: "st", 2: "nd", 3: "rd" }[n % 10] || "th"}`;
}

// Clock bar from `left` at receipt, not from the host's clock.
function startClock() {
  const id = ++clockLoop;
  const tick = () => {
    if (clockLoop !== id) return;
    const fill = $("clockFill");
    if (fill) {
      const left = Math.max(0, clockDeadline - performance.now());
      fill.style.transform = `scaleX(${Math.min(1, left / CLOCK_TOTAL_MS)})`;
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

/* ---- input ---- */

function onScreenClick(e) {
  const g = guest;
  const s = snapshot;
  if (!g || !s) return;

  const opt = e.target.closest(".option");
  if (opt && !opt.disabled) {
    const index = Number(opt.dataset.index);
    if (s.phase !== "question" || !Number.isInteger(index) || s.q == null || pending) return;
    pending = { q: s.q, index };
    g.send({ type: "input", action: "answer", index, q: s.q });
    if (s.mode === "party") rankedTap(index);
    clearTimeout(pendingTimer);
    // If no snapshot confirms it, let the player tap again.
    pendingTimer = setTimeout(() => {
      if (pending && snapshot?.q === pending.q) {
        const unanswered =
          snapshot.mode === "party" ? snapshot.you.chosen == null : snapshot.chosen == null;
        if (unanswered) {
          pending = null;
          rerender();
        }
      }
    }, PENDING_TIMEOUT_MS);
    rerender();
    return;
  }

  const act = e.target.closest("[data-act]")?.dataset.act;
  if (act === "submit") {
    submitRanked();
    return;
  }
  if (act === "next" || act === "again") {
    g.send({ type: "input", action: act });
  }
}

/* ---- theme modal, as on the main page ---- */

function buildThemeModal() {
  const grid = $("swatchGrid");
  grid.innerHTML = COLOR_THEMES.map(
    (t) => `
      <button class="swatch" data-theme-id="${t.id}" style="--swatch-color:${t.hex}" type="button" aria-label="${escapeHtml(t.label)}">
        <span class="swatch-dot"></span>
        <span class="swatch-label">${escapeHtml(t.label)}</span>
      </button>`
  ).join("");
  syncThemeModal();
  grid.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-theme-id]");
    if (!btn) return;
    applyColorTheme(btn.dataset.themeId);
    syncThemeModal();
  });
  $("modeToggle").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-mode]");
    if (!btn) return;
    applyMode(btn.dataset.mode);
    syncThemeModal();
  });
  document.addEventListener("uwu:modechange", syncThemeModal);

  document.querySelectorAll("[data-close-modal]").forEach((btn) => {
    btn.addEventListener("click", () => closeModal(btn.dataset.closeModal));
  });
  document.querySelectorAll(".modal-backdrop").forEach((backdrop) => {
    backdrop.addEventListener("click", (e) => {
      if (e.target === backdrop) closeModal(backdrop.id);
    });
  });
  $("themeBtn").addEventListener("click", () => openModal("themeModal"));
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeTopModal();
  });
}

function syncThemeModal() {
  const activeTheme = getStoredColorTheme();
  const pref = getModePreference();
  document.querySelectorAll("#swatchGrid .swatch").forEach((el) => {
    el.classList.toggle("active", el.dataset.themeId === activeTheme);
  });
  document.querySelectorAll("#modeToggle .mode-btn").forEach((el) => {
    const on = el.dataset.mode === pref;
    el.classList.toggle("active", on);
    el.setAttribute("aria-pressed", String(on));
  });
  const note = $("modeNote");
  note.hidden = pref !== "time";
  if (pref === "time") note.textContent = `Following the clock. Currently ${getStoredMode()}.`;
  const span = document.querySelector("#themeBtn [data-icon]");
  span.setAttribute("data-icon", getStoredMode() === "dark" ? "moon" : "sun");
  hydrateIcons($("themeBtn"));
}

/* ---- boot ---- */

async function boot() {
  initTheme();
  hydrateIcons();
  buildThemeModal();
  initUpdateBar();

  let lib = null;
  try {
    lib = await loadP2p();
  } catch {
    // Reported when the person tries to join.
  }
  const norm = (v) => (lib ? lib.normaliseCode(v) : String(v || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6));

  const params = new URLSearchParams(location.search);
  // A reload of an online match rejoins it, even if the address lost its code.
  const remembered = readMatch();
  const fromLink = norm(params.get("id")) || (remembered ? norm(remembered.code) : "");
  $("codeInput").value = fromLink || norm(lsGet(LAST_KEY));
  $("nameInput").value = (lsGet(NAME_KEY) || getSettings().name || "").slice(0, 20);

  $("codeInput").addEventListener("input", (e) => {
    const el = e.target;
    const upper = el.value.toUpperCase();
    if (upper !== el.value) el.value = upper;
  });
  $("joinForm").addEventListener("submit", (e) => {
    e.preventDefault();
    join($("codeInput").value);
  });
  $("cancelBtn").addEventListener("click", cancel);
  $("backBtn").addEventListener("click", cancel);
  $("reconnectBtn").addEventListener("click", () => join(code || $("codeInput").value));
  $("reloadBtn").addEventListener("click", () => location.reload());
  $("leaveBtn").addEventListener("click", leave);
  initChat((text) => guest?.send({ type: "chat", text }));
  $("screen").addEventListener("click", onScreenClick);

  // Back from the background. Never retry `unreachable`: the network has not
  // changed.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    if (view === "live") requestWakeLock();
    if (code && !ended && (guest?.status === "dropped" || (rejoining() && !guest))) join(code);
  });
  window.addEventListener("offline", () => {
    if (view === "form" && !$("statusLine").textContent) say(offlineHint());
  });
  window.addEventListener("online", () => {
    if (view === "form" && $("statusLine").textContent === "Joining needs a connection.") say("");
  });

  // For testing the relay from devtools: mrttriviaJoin(code, { forceRelay: true }).
  window.mrttriviaJoin = (c, opts) => join(c, opts);

  if (params.has("debug")) {
    // Feed fake snapshots: __mrttriviaDebug.snapshot({ type: "state", ... })
    window.__mrttriviaDebug = {
      snapshot(m) {
        if (view !== "live") startLive(false);
        lastHeard = Date.now();
        applySnapshot(m);
      },
      sent: [],
    };
    guest = { send: (m) => window.__mrttriviaDebug.sent.push(m), status: "connected", close() {}, leave() {} };
  }

  // Opened by "Find a match": join the matched code, and give the host a few
  // seconds to register with the broker.
  if (remembered && fromLink && norm(remembered.code) === fromLink) {
    online = remembered;
    if (typeof remembered.name === "string" && remembered.name.trim()) $("nameInput").value = remembered.name.trim().slice(0, 20);
    retryUntil = Date.now() + MATCH_RETRY_FOR_MS;
  }
  if (online) {
    const host = Array.isArray(online.players) ? online.players.find((p) => p?.host) : null;
    const names = Array.isArray(online.players) ? online.players.map((p) => String(p?.name ?? "")).filter(Boolean).slice(0, 8) : [];
    if (names.length) {
      $("onlineHost").hidden = false;
      $("onlineHost").textContent = `Players: ${names.join(", ")}${host ? `. Host: ${String(host.name ?? "")}` : ""}.`;
    }
  }

  setView("form");
  say(offlineHint());
  if (fromLink && lib) {
    // From a QR scan: join without another tap.
    join(fromLink);
  } else if (fromLink && !lib) {
    showForm(navigator.onLine === false ? "Joining needs a connection." : "Could not load pairing. Check your connection.");
  }
}

boot();
