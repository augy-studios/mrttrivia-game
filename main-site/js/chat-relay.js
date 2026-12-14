// The host's side of live chat, without the DOM or the network, so it can be
// tested in node. multiplayer.js feeds it what arrives and sends what it
// returns. Chat is never stored anywhere: it lives in memory until the game
// ends.

import { cleanChat, makeRateLimit } from "./chat-core.js";
import { validPlayerId } from "./player-id.js";

// Decides what to do with one message from `from` (a player number), whose
// name comes from the host's own player list, never from the message.
//   { kind: "drop" }              not text, or nothing left after cleaning
//   { kind: "slow" }              over the rate limit: tell only the sender
//   { kind: "send", message }     relay to everyone, sender included
export function makeChatRelay(limiter = makeRateLimit()) {
  return {
    handle(from, name, raw, now = Date.now()) {
      const text = cleanChat(raw);
      if (text === null) return { kind: "drop" };
      if (!limiter.allow(from, now)) return { kind: "slow" };
      return { kind: "send", message: { type: "chat", from, name, text } };
    },
    forget(from) {
      limiter.forget(from);
    },
  };
}

// The hidden ids of removed players, kept in session storage so a reload that
// reopens the same code still refuses them. `store` is { get, set, remove }
// over sessionStorage. Nothing here leaves the host.
export const BANNED_IDS_KEY = "mrttrivia.bannedPids";
export const MAX_BANNED_IDS = 50;

export function loadBannedIds(store, key = BANNED_IDS_KEY) {
  try {
    const list = JSON.parse(store.get(key) ?? "[]");
    return Array.isArray(list) ? list.map(validPlayerId).filter(Boolean).slice(-MAX_BANNED_IDS) : [];
  } catch {
    return [];
  }
}

export function saveBannedIds(store, ids, key = BANNED_IDS_KEY) {
  const list = ids.map(validPlayerId).filter(Boolean).slice(-MAX_BANNED_IDS);
  if (list.length) store.set(key, JSON.stringify(list));
  else store.remove(key);
}

// Players the host removed: refused for the rest of the session, by peer id
// and by the key the browser sends in its hello.
export function makeBanList() {
  const ids = new Set();
  const keys = new Set();
  return {
    ban(id, key) {
      if (id) ids.add(id);
      if (key) keys.add(key);
    },
    has(id, key) {
      return ids.has(id) || (typeof key === "string" && keys.has(key));
    },
    clear() {
      ids.clear();
      keys.clear();
    },
  };
}
