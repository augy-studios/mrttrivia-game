// The chat panel for party mode and online matches. DOM only: party.js owns
// the protocol and the host's clean, rate limit and relay. Nothing here is
// stored or sent anywhere but through the callbacks party.js gives it, and
// every message is drawn with textContent, never as markup.

import { CHAT_KEEP, CHAT_MAX, QUICK_CHAT, chatEnabled, cleanChat, setChatEnabled } from "./chat-core.js";
import { hydrateIcons } from "./ui.js";

let onSend = () => {};
let connected = false; // a multiplayer session is live
let selfId = null;
let root = null;
const els = {};
const lines = []; // { id, name, text, own, system }
const muted = new Set(); // sender ids, this session only
let unread = 0;
let open = false;
let slowTimer = 0;

const el = (tag, props = {}, ...kids) => {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === "text") node.textContent = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? "" : String(v));
  }
  node.append(...kids.filter(Boolean));
  return node;
};
const icon = (name) => el("span", { "data-icon": name });

function build() {
  if (root) return;
  els.fab = el("button", { class: "chat-fab icon-btn", type: "button", "aria-label": "Open chat", "aria-expanded": "false", onclick: () => setOpen(!open) }, icon("chat"));
  els.badge = el("span", { class: "chat-badge hidden", "aria-hidden": "true" });
  els.fab.append(els.badge);
  // Chat off on this device: the only way back on a page with no settings.
  els.on = el("button", { class: "chat-on chip hidden", type: "button", text: "Chat is off. Turn on", onclick: () => switchChat(true) });

  els.log = el("div", { class: "chat-log", role: "log", "aria-live": "polite", "aria-label": "Chat messages" });
  els.note = el("p", { class: "chat-note", role: "status", "aria-live": "polite" });
  els.input = el("input", {
    class: "field chat-input",
    type: "text",
    maxlength: String(CHAT_MAX),
    placeholder: "Say something",
    autocomplete: "off",
    autocapitalize: "sentences",
    enterkeyhint: "send",
    "aria-label": "Chat message",
  });
  els.count = el("span", { class: "chat-count", "aria-hidden": "true" });
  els.input.addEventListener("input", () => {
    const left = CHAT_MAX - els.input.value.length;
    els.count.textContent = left <= 30 ? String(left) : "";
  });
  // Typing here must never reach the game's number-key answers.
  els.input.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter") {
      e.preventDefault();
      submit();
    } else if (e.key === "Escape") {
      setOpen(false);
    }
  });
  const form = el(
    "div",
    { class: "chat-form" },
    els.input,
    els.count,
    el("button", { class: "btn btn-primary chat-send", type: "button", onclick: submit, text: "Send" })
  );
  const quick = el(
    "div",
    { class: "chat-quick" },
    QUICK_CHAT.map((q) => el("button", { class: "chip chat-chip", type: "button", text: q, onclick: () => send(q) }))
  );
  const head = el(
    "div",
    { class: "chat-head" },
    el("strong", { text: "Chat" }),
    el("button", { class: "chat-off", type: "button", text: "Turn chat off", onclick: () => switchChat(false) }),
    el("button", { class: "icon-btn small", type: "button", "aria-label": "Close chat", onclick: () => setOpen(false) }, icon("close"))
  );
  els.panel = el("section", { class: "chat-panel hidden", "aria-label": "Chat" }, head, els.log, els.note, quick, form);
  root = el("div", { class: "chat-root hidden" }, els.panel, els.on, els.fab);
  document.body.append(root);
  hydrateIcons(root);
}

function submit() {
  const text = els.input.value;
  if (send(text)) {
    els.input.value = "";
    els.count.textContent = "";
  }
}

function send(raw) {
  if (!connected || !chatEnabled()) return false;
  const text = cleanChat(raw);
  if (!text) return false;
  onSend(text);
  return true;
}

function setOpen(on) {
  open = on && connected && chatEnabled();
  els.panel.classList.toggle("hidden", !open);
  els.fab.setAttribute("aria-expanded", String(open));
  if (open) {
    unread = 0;
    paintBadge();
    paintLog(true);
    els.input.focus({ preventScroll: true });
  }
}

function paintBadge() {
  els.badge.textContent = unread > 9 ? "9+" : String(unread);
  els.badge.classList.toggle("hidden", !unread);
  els.fab.setAttribute("aria-label", unread ? `Open chat, ${unread} unread` : "Open chat");
}

function paintLog(stick) {
  const nearEnd = els.log.scrollHeight - els.log.scrollTop - els.log.clientHeight < 40;
  els.log.replaceChildren(
    ...lines
      .filter((l) => l.system || !muted.has(l.id))
      .map((l) => {
        if (l.system) return el("p", { class: "chat-line system", text: l.text });
        const line = el(
          "p",
          { class: `chat-line${l.own ? " own" : ""}` },
          el("span", { class: "chat-name", text: `${l.name}: ` }),
          el("span", { class: "chat-text", text: l.text })
        );
        if (!l.own) {
          line.append(
            el("button", {
              class: "chat-mute",
              type: "button",
              text: "Mute",
              "aria-label": `Mute ${l.name}`,
              onclick: () => {
                muted.add(l.id);
                paintLog(false);
              },
            })
          );
        }
        return line;
      })
  );
  paintMuted();
  if (stick || nearEnd) els.log.scrollTop = els.log.scrollHeight;
}

// Who is muted, with a way back, shown above the box only when someone is.
function paintMuted() {
  const names = new Map();
  for (const l of lines) if (!l.system && muted.has(l.id)) names.set(l.id, l.name);
  els.log.append(
    ...[...muted].map((id) =>
      el(
        "p",
        { class: "chat-line system" },
        `${names.get(id) ?? "A player"} is muted. `,
        el("button", { class: "chat-mute", type: "button", text: "Unmute", onclick: () => { muted.delete(id); paintLog(false); } })
      )
    )
  );
}

function switchChat(on) {
  setChatEnabled(on);
  refresh();
  syncToggle();
}

function refresh() {
  if (!root) return;
  const show = connected && chatEnabled();
  root.classList.toggle("hidden", !connected);
  els.fab.classList.toggle("hidden", !show);
  els.on.classList.toggle("hidden", !connected || show);
  if (!show) setOpen(false);
}

function syncToggle() {
  const btn = document.getElementById("chatToggle");
  if (!btn) return;
  const on = chatEnabled();
  btn.setAttribute("aria-checked", String(on));
  btn.querySelector(".switch-state").textContent = on ? "On" : "Off";
}

/* ---- what party.js calls ---- */

export function initChat(send) {
  onSend = send;
  build();
  document.getElementById("chatToggle")?.addEventListener("click", () => switchChat(!chatEnabled()));
  syncToggle();
}

// Whether a multiplayer link is up. The panel shows only then; the messages
// stay across a short drop.
export function chatLink(on) {
  if (!root) return;
  connected = on;
  syncToggle();
  refresh();
}

// The session is over: forget everything.
export function chatReset() {
  if (!root) return;
  lines.length = 0;
  muted.clear();
  unread = 0;
  selfId = null;
  paintBadge();
  els.note.textContent = "";
  els.log.replaceChildren();
  chatLink(false);
}

export function chatSetSelf(id) {
  selfId = id;
}

export function chatReceive({ from, name, text, mine }) {
  if (!root || !connected || !chatEnabled()) return;
  if (typeof text !== "string" || typeof from !== "string") return;
  const clean = cleanChat(text);
  if (!clean) return;
  const own = mine === true || from === selfId;
  lines.push({ id: from.slice(0, 40), name: String(name ?? "Player").slice(0, 20), text: clean, own });
  while (lines.length > CHAT_KEEP) lines.shift();
  if (muted.has(from)) return;
  if (open) paintLog(false);
  else if (!own) {
    unread += 1;
    paintBadge();
  }
}

export function chatSlow() {
  if (!root) return;
  els.note.textContent = "Slow down a little.";
  clearTimeout(slowTimer);
  slowTimer = setTimeout(() => (els.note.textContent = ""), 2500);
}
