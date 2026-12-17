// Host and guest pairing over PeerJS: STUN first, and a Cloudflare TURN relay
// for a guest whose direct attempt could not open. Built to
// docs/STUN-p2p-spec.md and docs/CFTURN-p2p-spec.md; read those before
// changing anything here.
//
// The built output must never hold a turn: or turns: URL or a credential.
// TURN servers arrive at runtime from /api/turn, and only on a guest's second
// attempt.

import { getPlayerId, validPlayerId } from "./player-id.js";

const PEERJS_URL = "https://cdnjs.cloudflare.com/ajax/libs/peerjs/1.5.4/peerjs.min.js";
const PEER_PREFIX = "mrttrivia-";
const CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXYZ23456789";
export const CODE_LENGTH = 6;
// 2: the join carries a hidden player id, so a removed player stays removed
// after a reload.
// 3: that id travels only in the guest's hello over the data channel, not in
// the connect metadata (which passes through the signalling server), and the
// host seats a guest only once its hello has passed the ban check.
export const PROTOCOL_VERSION = 3;
export const CONNECT_TIMEOUT_MS = 15000;
// A link that opens but sends no hello is dropped after this long.
export const HELLO_TIMEOUT_MS = 10000;

// STUN only. Supplying `config` replaces PeerJS's default, which includes a
// public TURN relay. Two operators, so one outage costs nothing.
const STUN_SERVERS = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun.cloudflare.com:3478" },
];
const TURN_ENDPOINT = "/api/turn";
const TURN_FETCH_TIMEOUT_MS = 5000;
export const RELAY_TIMEOUT_MS = 20000; // allocation adds a little time

// Every new Peer goes through this. One call site that forgets it brings
// PeerJS's own TURN back for that path.
function peerOptions(iceServers = STUN_SERVERS) {
  return { debug: 0, config: { iceServers } };
}

const BROKER_ERRORS = new Set(["network", "server-error", "socket-error", "socket-closed", "disconnected"]);

/* ---- codes ---- */

export function generateCode() {
  // Bytes at or above this would make some characters likelier than others.
  const limit = 256 - (256 % CODE_ALPHABET.length);
  let code = "";
  while (code.length < CODE_LENGTH) {
    const [byte] = crypto.getRandomValues(new Uint8Array(1));
    if (byte < limit) code += CODE_ALPHABET[byte % CODE_ALPHABET.length];
  }
  return code;
}

export function normaliseCode(input) {
  return String(input || "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, CODE_LENGTH);
}

export function isValidCode(input) {
  const code = normaliseCode(input);
  return code.length === CODE_LENGTH && [...code].every((c) => CODE_ALPHABET.includes(c));
}

/* ---- library ---- */

let peerLibrary = null;

function loadPeerJs() {
  if (peerLibrary) return Promise.resolve(peerLibrary);
  if (window.Peer) return Promise.resolve((peerLibrary = window.Peer));

  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = PEERJS_URL;
    script.async = true;
    script.onload = () =>
      window.Peer ? resolve((peerLibrary = window.Peer)) : reject(new Error("PeerJS did not define Peer"));
    script.onerror = () => {
      script.remove();
      reject(new Error("Could not load PeerJS"));
    };
    document.head.appendChild(script);
  });
}

export function describePeerError(error) {
  switch (error?.type) {
    case "peer-unavailable":
      return "Nobody is hosting with that code. Check it and try again.";
    case "unavailable-id":
      return "That code is already in use. Generate a new one.";
    case "network":
    case "server-error":
    case "socket-error":
    case "socket-closed":
      return "Cannot reach the pairing service. Everything else still works.";
    case "browser-incompatible":
      return "This browser cannot make peer-to-peer connections.";
    default:
      return "The connection failed.";
  }
}

/* ---- relay ---- */

let relayCache = null; // { iceServers, expiresAt }, in memory only

function hasTurn(iceServers) {
  return iceServers.some((s) => [].concat(s?.urls ?? []).some((u) => /^turns?:/.test(String(u))));
}

// STUN + TURN list, or null if the relay is unavailable for any reason: a
// 403, 429, 503, a timeout or a bad reply all look the same to the caller.
export async function getRelayIceServers() {
  if (relayCache && Date.now() < relayCache.expiresAt) return relayCache.iceServers;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TURN_FETCH_TIMEOUT_MS);
  try {
    const r = await fetch(TURN_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
      signal: controller.signal,
    });
    if (!r.ok) return null;
    const { iceServers, ttl } = await r.json();
    if (!Array.isArray(iceServers) || !hasTurn(iceServers)) return null;

    // Keep the STUN entries so a direct pair can still win.
    const list = [...STUN_SERVERS, ...iceServers];
    // Reuse until 10 minutes before expiry.
    const seconds = Number.isFinite(ttl) ? ttl : 0;
    relayCache = { iceServers: list, expiresAt: Date.now() + Math.max(0, seconds - 600) * 1000 };
    return list;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Whether a link's selected candidate pair goes through a relay. The host can
// ask about its own links too: a relayed guest shows a relay remote candidate.
export async function isRelayed(link) {
  const pc = link?.peerConnection;
  if (!pc) return false;
  let stats;
  try {
    stats = await pc.getStats();
  } catch {
    return false;
  }

  let pair = null;
  stats.forEach((s) => {
    if (s.type === "transport" && s.selectedCandidatePairId) pair = stats.get(s.selectedCandidatePairId);
  });
  if (!pair) {
    stats.forEach((s) => {
      if (s.type === "candidate-pair" && s.nominated && s.state === "succeeded") pair = s;
    });
  }
  if (!pair) return false;

  const local = stats.get(pair.localCandidateId);
  const remote = stats.get(pair.remoteCandidateId);
  return local?.candidateType === "relay" || remote?.candidateType === "relay";
}

/* ---- shared ---- */

class Connection extends EventTarget {
  constructor() {
    super();
    this.peer = null;
    this.status = "idle";
  }

  setStatus(status, detail = {}) {
    this.status = status;
    this.dispatchEvent(new CustomEvent("status", { detail: { status, ...detail } }));
  }

  bindLink(link) {
    // A link that closes without ever opening never reached the other device.
    let everOpened = false;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      this.onLinkClosed(link, everOpened);
    };

    link.on("open", () => {
      everOpened = true;
      this.onLinkOpen(link);
    });
    link.on("data", (message) => {
      if (!message || typeof message !== "object" || typeof message.type !== "string") return;
      // The host holds back everything from a link that has not said hello.
      if (this.onLinkMessage?.(link, message) === false) return;
      this.onLinkData?.(link);
      this.dispatchEvent(new CustomEvent("message", { detail: { message, from: link.peer } }));
    });
    link.on("close", finish);
    link.on("error", finish);
  }

  // The broker socket can drop while channels stay up. Re-register under the
  // same id, backing off while it keeps failing.
  watchBroker() {
    const peer = this.peer;
    let delay = 1000;
    peer.on("open", () => {
      delay = 1000;
    });
    peer.on("disconnected", () => {
      setTimeout(() => {
        if (this.peer === peer && !peer.destroyed && peer.disconnected) peer.reconnect();
      }, delay);
      delay = Math.min(delay * 2, 30000);
    });
  }

  destroyPeer() {
    // Cleared first, so the disconnect that destroy() causes is not retried.
    const peer = this.peer;
    this.peer = null;
    peer?.destroy();
  }
}

/* ---- host ---- */

// The hidden player id (js/player-id.js) in a guest's hello, if it looks like
// one of ours. Host side only: never relayed, shown, logged or sent anywhere,
// and never in the connect metadata, which the signalling server sees.
export function hiddenIdOf(hello) {
  return validPlayerId(hello?.hid);
}

// Seat ids come from the guest's connect metadata. Anything else is ignored.
export function seatOf(metadata) {
  const seat = metadata?.seat;
  return typeof seat === "string" && /^[A-Za-z0-9_-]{8,40}$/.test(seat) ? seat : null;
}

// Whether a newcomer asking for `seat` may be seated, given the seats of the
// links already held (null for a link with none). The same seat is a
// reconnect and replaces its own old link; anybody else is `full` once the
// seats are taken. `reserved` is the seat a single-guest host keeps for its
// guest while that guest's link is down: a stranger does not get it either.
export function seatDecision({ maxGuests, heldSeats, seat, reserved = null }) {
  const others = heldSeats.filter((s) => !(seat && s === seat)).length;
  if (others >= maxGuests) return "full";
  if (maxGuests === 1 && reserved && seat !== reserved) return "full";
  return "seat";
}

export class Host extends Connection {
  // The hidden ids of removed players, for the host to keep across a reload.
  bannedIds() {
    return [...this.banned].filter((x) => x.startsWith("hid:")).map((x) => x.slice(4));
  }

  // Ids brought back after a reload that reopens the same code.
  banIds(ids) {
    for (const id of ids) if (validPlayerId(id)) this.banned.add(`hid:${id}`);
  }

  // silenceMs: drop a guest not heard from for this long (0 turns it off).
  // Guests send a ping when they have nothing else to say.
  constructor({ maxGuests = 1, silenceMs = 0 } = {}) {
    super();
    this.maxGuests = maxGuests;
    this.silenceMs = silenceMs;
    this.links = new Map(); // guest peer id -> open link
    this.heard = new Map(); // guest peer id -> last message time
    this.sweeper = null;
    this.banned = new Set(); // peer ids, "seat:<id>" and "hid:<id>" the host removed
    this.pending = new Map(); // peer id -> { link, timer }: open, but no hello yet
    this.hids = new Map(); // peer id -> hidden player id from its hello; never leaves the host
    // Set by the owner: false by default. With one guest, true keeps the
    // seat for the guest who held it, even while its link is down.
    this.holdSeat = false;
    this.reserved = null; // the seat of the single guest seated last
    // Set by the owner: (seat) -> false when the app has no room for it.
    this.canSeat = null;
  }

  isBanned(peer, seat, hid) {
    return this.banned.has(peer) || (seat && this.banned.has(`seat:${seat}`)) || (hid && this.banned.has(`hid:${hid}`));
  }

  // Told why, then closed once the message has flushed.
  refuse(link, type) {
    try {
      link.send({ type });
    } catch {
      // Closing it anyway.
    }
    link.close({ flush: true });
  }

  // No relay on the host by default; see "Optional: host-side relay" in
  // docs/CFTURN-p2p-spec.md. A relayed guest still reaches a host on ordinary
  // NAT, because a relay candidate is a public address.
  async start(code) {
    const Peer = await loadPeerJs();
    this.code = code;
    this.setStatus("connecting");

    this.peer = new Peer(PEER_PREFIX + code, peerOptions());
    this.watchBroker();

    this.peer.on("open", () => this.refreshStatus());
    this.peer.on("connection", (link) => {
      const seat = seatOf(link.metadata);
      if (this.isBanned(link.peer, seat, null)) {
        // Removed by the host: refused for the rest of this session.
        link.on("open", () => this.refuse(link, "kicked"));
        return;
      }
      // Nothing is seated yet: the link waits for its hello (see admit).
      this.bindLink(link);
    });
    this.peer.on("error", (error) => {
      if (error?.type === "unavailable-id") {
        this.setStatus("error", { message: describePeerError(error), taken: true, type: error.type });
        return;
      }
      // Guests already attached do not need the broker.
      if (this.links.size > 0 && BROKER_ERRORS.has(error?.type)) return;
      // A guest that went away before answering is not the host's problem.
      if (error?.type === "peer-unavailable") return;
      this.setStatus("error", { message: describePeerError(error), type: error?.type });
    });

    if (this.silenceMs > 0) {
      clearInterval(this.sweeper);
      this.sweeper = setInterval(() => this.dropSilent(), 1000);
    }
  }

  // An open link is only pending: it has no seat, is in no list and displaces
  // nobody until its hello arrives and passes the ban check. No hello within
  // HELLO_TIMEOUT_MS and it is dropped.
  onLinkOpen(link) {
    if (this.links.get(link.peer) === link || this.pending.has(link.peer)) return;
    const timer = setTimeout(() => {
      if (this.pending.get(link.peer)?.link !== link) return;
      this.pending.delete(link.peer);
      link.close();
    }, HELLO_TIMEOUT_MS);
    this.pending.set(link.peer, { link, timer });
  }

  // Everything from a pending link but its hello is ignored. Returns false to
  // keep a message from the app.
  onLinkMessage(link, message) {
    const held = this.pending.get(link.peer);
    if (!held || held.link !== link) return true;
    if (message.type !== "hello") return false;
    clearTimeout(held.timer);
    this.pending.delete(link.peer);
    if (message.v !== PROTOCOL_VERSION) {
      // Never seated: it only gets told to reload.
      this.refuse(link, "old");
      return false;
    }
    const hid = hiddenIdOf(message);
    if (this.isBanned(link.peer, seatOf(link.metadata), hid)) {
      this.refuse(link, "kicked");
      return false;
    }
    return this.admit(link, hid);
  }

  // The guest's hello passed: now it takes a seat.
  admit(link, hid) {
    const seat = seatOf(link.metadata);
    const heldSeats = [...this.links.values()].map((l) => seatOf(l.metadata));
    const reserved = this.holdSeat ? this.reserved : null;
    const full =
      seatDecision({ maxGuests: this.maxGuests, heldSeats, seat, reserved }) === "full" ||
      (this.canSeat && !this.canSeat(seat ?? link.peer));
    if (full) {
      this.refuse(link, "full");
      return false;
    }
    // The same seat coming back (a reload, a new peer id) replaces its old
    // link rather than taking a second seat.
    if (seat) {
      for (const old of [...this.links.values()]) if (seatOf(old.metadata) === seat) this.drop(old, true);
    }
    if (this.maxGuests === 1) this.reserved = seat;
    this.links.set(link.peer, link);
    this.heard.set(link.peer, Date.now());
    if (hid) this.hids.set(link.peer, hid);
    this.dispatchEvent(new CustomEvent("join", { detail: { id: link.peer, metadata: link.metadata, hid } }));
    this.refreshStatus();
    return true;
  }

  onLinkData(link) {
    if (this.links.get(link.peer) === link) this.heard.set(link.peer, Date.now());
  }

  onLinkClosed(link) {
    // A link that closes while still waiting for its hello never joined.
    const held = this.pending.get(link.peer);
    if (held?.link === link) {
      clearTimeout(held.timer);
      this.pending.delete(link.peer);
    }
    // Links this end dropped, and links that never opened, are not in the map.
    if (this.links.get(link.peer) !== link) return;
    this.links.delete(link.peer);
    this.heard.delete(link.peer);
    this.hids.delete(link.peer);
    this.dispatchEvent(new CustomEvent("leave", { detail: { id: link.peer, metadata: link.metadata } }));
    this.refreshStatus();
  }

  // A channel to a device that simply vanished can take tens of seconds to
  // report close. Silence is measured in time, not missed messages.
  dropSilent() {
    const now = Date.now();
    for (const [id, link] of [...this.links]) {
      if (now - (this.heard.get(id) ?? now) > this.silenceMs) this.drop(link, true);
    }
  }

  // A guest that dropped and one that never came look the same from here.
  refreshStatus() {
    this.setStatus(this.links.size > 0 ? "connected" : "waiting");
  }

  // Removed before closing: close() emits "close" synchronously. With
  // `announce`, the app still hears "leave", for drops it did not ask for.
  drop(link, announce = false) {
    if (this.links.get(link.peer) !== link) {
      link.close();
      return;
    }
    this.links.delete(link.peer);
    this.heard.delete(link.peer);
    this.hids.delete(link.peer);
    link.close();
    if (announce) {
      this.dispatchEvent(new CustomEvent("leave", { detail: { id: link.peer, metadata: link.metadata } }));
      this.refreshStatus();
    }
  }

  // Remove a guest for good: told why, then closed after the message flushes,
  // and its peer id and seat refused if they come back. The app does not hear
  // "leave"; it removes the player itself.
  kick(id) {
    const link = this.links.get(id);
    if (!link) return false;
    this.banned.add(id);
    const seat = seatOf(link.metadata);
    if (seat) this.banned.add(`seat:${seat}`);
    const hid = this.hids.get(id);
    if (hid) this.banned.add(`hid:${hid}`);
    try {
      link.send({ type: "kicked" });
    } catch {
      // Closing it anyway.
    }
    this.links.delete(id);
    this.heard.delete(id);
    this.hids.delete(id);
    link.close({ flush: true });
    this.refreshStatus();
    return true;
  }

  // To one guest when `to` is given, otherwise to all of them.
  send(message, to) {
    for (const [id, link] of this.links) {
      if (to && id !== to) continue;
      try {
        link.send(message);
      } catch {
        // Closed between the check and the send; its close handler reports it.
      }
    }
  }

  // A last message to every guest, then their links close behind it. No
  // "leave" events: the caller is the one going.
  farewell(message) {
    for (const link of [...this.links.values()]) {
      this.links.delete(link.peer);
      this.heard.delete(link.peer);
      this.hids.delete(link.peer);
      try {
        link.send(message);
      } catch {
        // Closing it anyway.
      }
      link.close({ flush: true });
    }
  }

  close() {
    clearInterval(this.sweeper);
    this.sweeper = null;
    for (const link of [...this.links.values()]) this.drop(link);
    // Links still waiting for a hello go too, so none can seat itself later.
    for (const [id, { link, timer }] of [...this.pending]) {
      clearTimeout(timer);
      this.pending.delete(id);
      link.close();
    }
    this.hids.clear();
    this.destroyPeer();
    this.setStatus("idle");
  }
}

/* ---- guest ---- */

export class Guest extends Connection {
  constructor() {
    super();
    this.link = null;
    this.timer = null;
  }

  // iceServers: undefined for the STUN only first attempt, or the list from
  // getRelayIceServers() for the relay attempt.
  async connect(code, metadata, { iceServers, timeoutMs = CONNECT_TIMEOUT_MS } = {}) {
    const Peer = await loadPeerJs();
    this.setStatus("connecting");

    this.peer = new Peer(peerOptions(iceServers));
    this.watchBroker();

    // Nothing errors when ICE cannot find a path; it just keeps trying.
    this.timer = setTimeout(() => {
      if (this.status !== "connecting") return;
      this.hangUp();
      this.setStatus("unreachable");
    }, timeoutMs);

    // once, not on: a broker reconnect fires "open" again.
    this.peer.once("open", () => {
      this.link = this.peer.connect(PEER_PREFIX + code, { reliable: true, metadata });
      this.bindLink(this.link);
    });
    this.peer.on("error", (error) => {
      if (this.status === "connected" && BROKER_ERRORS.has(error?.type)) return;
      this.hangUp();
      this.setStatus("error", { message: describePeerError(error), type: error?.type });
    });
  }

  onLinkOpen(link) {
    if (link !== this.link) return;
    clearTimeout(this.timer);
    this.setStatus("connected");
    // The hidden player id travels here, over the data channel, and nowhere
    // else: not in the connect metadata, which the signalling server sees.
    this.send({ type: "hello", v: PROTOCOL_VERSION, hid: getPlayerId() });
  }

  onLinkClosed(link, everOpened) {
    if (link !== this.link) return;
    this.link = null;
    this.setStatus(everOpened ? "dropped" : "unreachable");
  }

  send(message) {
    if (!this.link?.open) return;
    try {
      this.link.send(message);
    } catch {
      // As on the host.
    }
  }

  // Leaving on purpose: `bye` first, and a flushed close so it arrives.
  leave() {
    this.send({ type: "bye" });
    clearTimeout(this.timer);
    const link = this.link;
    const peer = this.peer;
    this.link = null;
    this.peer = null;
    link?.close({ flush: true });
    setTimeout(() => peer?.destroy(), 1000);
    this.setStatus("idle");
  }

  hangUp() {
    clearTimeout(this.timer);
    const link = this.link;
    this.link = null;
    link?.close();
    this.destroyPeer();
  }

  close() {
    this.hangUp();
    this.setStatus("idle");
  }
}
