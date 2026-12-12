// The game screen. The API holds every rule and every answer; this shows
// what it says and sends which option was tapped.

import { api } from "./api.js";
import { openLeaderboard } from "./leaderboard.js";
import { getSettings, saveSettings } from "./settings.js";
import { openStations } from "./stations.js";
import { escapeHtml, hydrateIcons } from "./ui.js";

const RUN_STORAGE = "mrttrivia.run";
const GONE = new Set(["run_not_found", "run_over", "run_expired", "question_not_found"]);

const $ = (id) => document.getElementById(id);

let runId = null;
let question = null;
// The answer to the question on screen, once given.
let result = null;
let busy = false;
// The index tapped while its answer is in flight, for the controller view.
let pending = null;
// The finished game's numbers, while the result panel is up.
let finished = null;
let noticeText = "";

// Which panel the card shows. While another screen has the card (a party,
// see suspendGame), the game still runs underneath but stays out of sight, and
// `held` remembers the panel to bring back.
let shown = "notice";
let held = null;
let suspended = false;
const listeners = new Set();

const store = {
  get: (key) => {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set: (key, value) => {
    try {
      localStorage.setItem(key, value);
    } catch {
      // Private mode: nothing to remember across reloads, nothing broken.
    }
  },
  remove: (key) => {
    try {
      localStorage.removeItem(key);
    } catch {
      // As above.
    }
  },
};

const PANELS = ["play", "result", "notice", "party"];

function showPanel(id) {
  if (suspended && id !== "party") {
    held = id;
    return changed();
  }
  shown = id;
  for (const panel of PANELS) $(panel).classList.toggle("hidden", panel !== id);
  changed();
}

// Whoever mirrors the game (the phone controller) hears about every change.
function changed() {
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      // A broken listener must not stop the game.
    }
  }
}

export function onGameChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function verdictText(r) {
  return r.correct ? `Right, +${r.points} points.` : `Not quite. The answer is ${question.options[r.answer_index]}.`;
}

// The controller view in docs/pairing.md, from what the game holds now.
export function gameView() {
  const view = {
    phase: "loading",
    q: null,
    index: null,
    total: null,
    score: 0,
    prompt: "",
    options: [],
    chosen: null,
    answer: null,
    correct: null,
    points: null,
    verdict: "",
    fact: "",
    finished: false,
    notice: "",
    result: null,
  };
  const panel = suspended ? held : shown;
  if (panel === "result" && finished) {
    view.phase = "result";
    view.score = finished.run_score;
    view.result = { score: finished.run_score, correct: finished.run_correct, total: finished.total };
  } else if (panel === "notice") {
    view.phase = starting ? "loading" : "notice";
    view.notice = starting ? "" : noticeText;
  } else if (panel === "play" && question) {
    view.phase = result ? "outcome" : "question";
    view.q = question.question_id;
    view.index = question.index;
    view.total = question.total;
    view.score = result ? result.run_score : question.run_score;
    view.prompt = question.prompt;
    view.options = [...question.options];
    view.chosen = result ? result.chosen_index : pending;
    if (result) {
      view.answer = result.answer_index;
      view.correct = result.correct;
      view.points = result.points;
      view.verdict = verdictText(result);
      view.fact = result.fact;
      view.finished = Boolean(result.finished);
    }
  }
  return view;
}

// A phone's tap, as the same call the host's own tap makes. Anything that does
// not fit what is on screen is dropped.
export function gameAction(action, index) {
  if (suspended) return;
  if (action === "answer") {
    if (shown === "play" && question && !result && !busy && Number.isInteger(index)) choose(index);
  } else if (action === "next") {
    if (shown === "play" && result && !busy) next();
  } else if (action === "again") {
    if (shown === "result" && !starting) playAgain();
  }
}

// A party takes the card over: the solo game hides and its keys go quiet.
export function suspendGame() {
  if (suspended) return;
  held = shown;
  suspended = true;
  showPanel("party");
}

export function resumeGame() {
  if (!suspended) return;
  suspended = false;
  showPanel(held ?? "notice");
  held = null;
}

function say(text, tone = "") {
  const el = $("feedback");
  el.textContent = text;
  el.className = `feedback${tone ? ` ${tone}` : ""}`;
}

// A question.

function restartBonusBar() {
  const fill = $("bonusBar").firstElementChild;
  fill.classList.remove("stopped");
  fill.style.animation = "none";
  void fill.offsetWidth;
  fill.style.animation = "";
}

function renderQuestion(q) {
  question = q;
  result = null;
  $("progress").textContent = `Question ${q.index} of ${q.total}`;
  $("score").textContent = q.run_score;
  $("prompt").textContent = q.prompt;
  $("options").innerHTML = q.options
    .map(
      (option, i) => `
        <button class="option" type="button" data-index="${i}">
          <span class="option-key" aria-hidden="true">${i + 1}</span>
          <span class="option-text">${escapeHtml(option)}</span>
          <span class="option-mark" aria-hidden="true"></span>
        </button>`
    )
    .join("");
  $("outcome").classList.add("hidden");
  $("nextBtn").classList.add("hidden");
  say("");
  showPanel("play");
  restartBonusBar();
  $("prompt").focus({ preventScroll: true });
}

function showOutcome(r) {
  result = r;
  $("options").querySelectorAll(".option").forEach((btn) => {
    const i = Number(btn.dataset.index);
    const right = i === r.answer_index;
    const wrong = i === r.chosen_index && !r.correct;
    btn.disabled = true;
    btn.classList.toggle("right", right);
    btn.classList.toggle("wrong", wrong);
    btn.classList.toggle("chosen", i === r.chosen_index);
    const mark = btn.querySelector(".option-mark");
    mark.dataset.icon = right ? "check" : wrong ? "cross" : "";
    delete mark.dataset.iconRendered;
    if (!right && !wrong) mark.innerHTML = "";
    if (right) btn.setAttribute("aria-label", `${question.options[i]}, the right answer`);
    if (wrong) btn.setAttribute("aria-label", `${question.options[i]}, your answer`);
  });
  hydrateIcons($("options"));
  $("bonusBar").firstElementChild.classList.add("stopped");

  const verdict = $("verdict");
  verdict.textContent = verdictText(r);
  verdict.className = `verdict ${r.correct ? "ok" : "miss"}`;
  $("fact").textContent = r.fact;
  $("outcome").classList.remove("hidden");
  $("score").textContent = r.run_score;

  $("nextLabel").textContent = r.finished ? "See your score" : "Next question";
  $("nextBtn").classList.remove("hidden");
  $("nextBtn").focus({ preventScroll: true });
}

function failed(err) {
  if (GONE.has(err.code)) return gameGone(err.code);
  const text =
    err.code === "offline"
      ? "No connection. Try again once you are back online."
      : err.status === 429
        ? err.message
        : "The game server did not answer. Try again in a moment.";
  say(text, "error");
}

async function choose(index) {
  if (busy || result || !question) return;
  busy = true;
  pending = index;
  changed();
  const buttons = [...$("options").querySelectorAll(".option")];
  buttons.forEach((b) => {
    b.disabled = true;
    b.classList.toggle("chosen", Number(b.dataset.index) === index);
  });
  try {
    showOutcome(await api.answer(question.question_id, index));
  } catch (err) {
    buttons.forEach((b) => {
      b.disabled = false;
      b.classList.remove("chosen");
    });
    failed(err);
  } finally {
    busy = false;
    pending = null;
    changed();
  }
}

async function next() {
  if (busy || !result) return;
  if (result.finished) return showResult(result);
  busy = true;
  $("nextBtn").disabled = true;
  try {
    renderQuestion(await api.nextQuestion(runId));
  } catch (err) {
    failed(err);
  } finally {
    busy = false;
    $("nextBtn").disabled = false;
    changed();
  }
}

// The end of a game.

function showResult(r) {
  finished = r;
  store.remove(RUN_STORAGE);
  $("resultScore").textContent = `${r.run_score} points`;
  $("resultCorrect").textContent = `${r.run_correct} of ${r.total} right.`;
  const prefs = getSettings();
  $("submitForm").classList.remove("hidden");
  $("submitted").classList.add("hidden");
  $("submitMsg").textContent = "";
  $("nameInput").value = prefs.name ?? "";
  $("submitBtn").disabled = false;
  showPanel("result");
  $("resultTitle").focus({ preventScroll: true });

  if (prefs.auto_submit && prefs.name) submitAs(prefs.name, true);
}

// Adds the game under a name, typed or saved. Any name that goes through
// becomes the saved one, as on Telegram.
async function submitAs(name, auto = false) {
  const msg = $("submitMsg");
  $("submitBtn").disabled = true;
  msg.textContent = auto ? `Adding as ${name}.` : "";
  try {
    const r = await api.submit(runId, name);
    saveSettings({ name: r.name });
    const games = r.games === 1 ? "1 game" : `${r.games} games`;
    $("submittedText").textContent =
      `Added as ${r.name}. Best score ${r.best_score}, ranked ${r.rank}. ` +
      `Total ${r.total} over ${games}, ranked ${r.total_rank}.`;
    $("submitForm").classList.add("hidden");
    $("submitted").classList.remove("hidden");
  } catch (err) {
    if (err.code === "offline") msg.textContent = "No connection. Try again once you are back online.";
    else if (auto && err.status === 400) msg.textContent = "Your saved name was refused, so this game was not added. Change it in Settings.";
    else if (auto && err.status !== 409 && err.status !== 410) msg.textContent = "This game could not be added automatically. Try the button.";
    else msg.textContent = err.message || "That did not go through. Try again in a moment.";
    if (err.code === "already_submitted" || err.code === "expired" || err.code === "too_fast") $("submitForm").classList.add("hidden");
    else $("submitBtn").disabled = false;
  }
}

function onSubmit(event) {
  event.preventDefault();
  const name = $("nameInput").value.trim();
  if (!name) {
    $("submitMsg").textContent = "Enter a name.";
    $("nameInput").focus();
    return;
  }
  submitAs(name);
}

// Starting and resuming.

function showNotice(text, iconName, { retry = null, stations = false } = {}) {
  $("notice").dataset.kind = iconName;
  $("noticeIcon").setAttribute("data-icon", iconName);
  hydrateIcons($("notice"));
  $("noticeText").textContent = text;
  noticeText = text;
  $("noticeBtn").classList.toggle("hidden", !retry);
  if (retry) $("noticeBtnLabel").textContent = retry;
  $("noticeStationsBtn").classList.toggle("hidden", !stations);
  showPanel("notice");
}

function gameGone(code) {
  store.remove(RUN_STORAGE);
  question = null;
  result = null;
  showNotice(code === "run_expired" ? "That game timed out after an hour." : "That game is over.", "train", {
    retry: "New game",
  });
}

function startFailed(err) {
  if (err.code === "offline") {
    showNotice(
      "You are offline. Questions need a connection, and this page carries on once you are back. The station list works offline.",
      "offline",
      { retry: "Try again", stations: true }
    );
  } else {
    showNotice(err.status === 429 ? err.message : "The game server did not answer. Try again in a moment.", "train", {
      retry: "Try again",
    });
  }
}

async function newGame() {
  const run = await api.newRun();
  runId = run.run_id;
  store.set(RUN_STORAGE, runId);
  renderQuestion(await api.nextQuestion(runId));
}

// A game left open in this browser carries on after a reload, on the same
// question if it was not answered yet.
async function resumeOrStart() {
  const saved = store.get(RUN_STORAGE);
  if (saved) {
    try {
      const q = await api.nextQuestion(saved);
      runId = saved;
      renderQuestion(q);
      return;
    } catch (err) {
      if (err.code === "offline") throw err;
      store.remove(RUN_STORAGE);
    }
  }
  await newGame();
}

let starting = false;

async function start() {
  if (starting) return;
  starting = true;
  changed();
  $("noticeBtn").disabled = true;
  $("playAgainBtn").disabled = true;
  try {
    await resumeOrStart();
  } catch (err) {
    startFailed(err);
  } finally {
    starting = false;
    $("noticeBtn").disabled = false;
    $("playAgainBtn").disabled = false;
    changed();
  }
}

async function playAgain() {
  store.remove(RUN_STORAGE);
  await start();
}

// 1 to 4 answer from the keyboard, when nothing else has the keys.
function onKey(event) {
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  if (suspended) return;
  if (document.querySelector(".modal-backdrop:not(.hidden)")) return;
  if (event.target.closest?.("input, textarea")) return;
  if ($("play").classList.contains("hidden") || result || !question) return;
  const index = Number(event.key) - 1;
  if (Number.isInteger(index) && index >= 0 && index < question.options.length) {
    event.preventDefault();
    choose(index);
  }
}

export function initGame() {
  $("options").addEventListener("click", (e) => {
    const btn = e.target.closest(".option");
    if (btn) choose(Number(btn.dataset.index));
  });
  $("nextBtn").addEventListener("click", next);
  $("submitForm").addEventListener("submit", onSubmit);
  $("playAgainBtn").addEventListener("click", playAgain);
  $("resultBoardBtn").addEventListener("click", () => openLeaderboard());
  $("noticeBtn").addEventListener("click", start);
  $("noticeStationsBtn").addEventListener("click", () => openStations());
  document.addEventListener("keydown", onKey);
  window.addEventListener("online", () => {
    const notice = $("notice");
    if (!notice.classList.contains("hidden") && notice.dataset.kind === "offline") start();
  });

  start();
}
