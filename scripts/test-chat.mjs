// Chat: the word filter, link stripping, length cap and rate limit the host
// applies to every message before relaying it, the host relay decisions, and
// kicking a guest. No DOM and no network: p2p.js only touches the window when
// a connection is opened, and the links here are fakes.
import assert from "node:assert/strict";
import { CHAT_MAX, cleanChat, makeRateLimit } from "../main-site/js/chat-core.js";
import { loadBannedIds, makeBanList, makeChatRelay, saveBannedIds } from "../main-site/js/chat-relay.js";
import { getPlayerId, validPlayerId } from "../main-site/js/player-id.js";
import { Host, PROTOCOL_VERSION } from "../main-site/js/p2p.js";

assert.equal(cleanChat("hello there"), "hello there");
assert.equal(cleanChat("   "), null);
assert.equal(cleanChat(42), null);
assert.notEqual(cleanChat("you are a b1tch"), "you are a b1tch", "filtered");
assert.equal(cleanChat("classic assessment"), "classic assessment", "no false positive");
assert.ok(!/evil\.com/.test(cleanChat("visit www.evil.com now") ?? ""), "links removed");
assert.ok([...(cleanChat("x".repeat(500)) ?? "")].length <= CHAT_MAX, "capped");
assert.equal(cleanChat("  lots   of\nspace  "), "lots of space");

const rl = makeRateLimit();
assert.deepEqual([0, 1, 2, 3].map((i) => rl.allow("p2", 1000 + i)), [true, true, true, false]);
assert.equal(rl.allow("p3", 1004), true, "per sender");
assert.equal(rl.allow("p2", 7000), true, "window passes");

// The host relay: name comes from the host's list, text is cleaned, rate limited.
const relay = makeChatRelay();
assert.deepEqual(relay.handle("p1", "Bob", "   ", 0), { kind: "drop" });
assert.deepEqual(relay.handle("p1", "Bob", { not: "text" }, 0), { kind: "drop" });
const sent = relay.handle("p1", "Bob", "  hi   all ", 0);
assert.deepEqual(sent, { kind: "send", message: { type: "chat", from: "p1", name: "Bob", text: "hi all" } });
relay.handle("p1", "Bob", "two", 1);
relay.handle("p1", "Bob", "three", 2);
assert.deepEqual(relay.handle("p1", "Bob", "four", 3), { kind: "slow" });
assert.equal(relay.handle("p2", "Cy", "hello", 3).kind, "send", "limit is per sender");

// Kicking: told, closed, and refused by peer id and by seat afterwards.
const log = [];
const fakeLink = (peer, seat) => ({
  peer,
  metadata: { seat },
  open: true,
  send: (m) => log.push([peer, m.type]),
  close: (o) => log.push([peer, "close", o?.flush === true]),
});
const host = new Host({ maxGuests: 4 });
const a = fakeLink("peerA", "seatAAAAAAAA");
host.links.set("peerA", a);
host.heard.set("peerA", 0);
assert.equal(host.kick("peerA"), true);
assert.deepEqual(log, [["peerA", "kicked"], ["peerA", "close", true]]);
assert.equal(host.links.size, 0);
assert.equal(host.kick("peerA"), false, "already gone");
assert.ok(host.banned.has("peerA") && host.banned.has("seat:seatAAAAAAAA"));

const bans = makeBanList();
bans.ban("x", "key1");
assert.ok(bans.has("x") && bans.has("y", "key1") && !bans.has("y", "other"));

// The hidden player id.
const mem = () => {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
};
globalThis.localStorage = mem();
const idA = getPlayerId();
assert.equal(getPlayerId(), idA, "stable across calls");
assert.equal(localStorage.getItem("uwugames.playerId"), idA);
assert.equal(validPlayerId(idA), idA);
for (const bad of [42, null, undefined, {}, "short", "x".repeat(65), "has space 12345678", "bad_chars!!!!!!"]) assert.equal(validPlayerId(bad), null);
const junk = mem();
junk.setItem("uwugames.playerId", "no");
globalThis.localStorage = junk;
const fresh = (await import("../main-site/js/player-id.js?fresh")).getPlayerId();
assert.notEqual(fresh, "no", "junk replaced");
assert.ok(validPlayerId(fresh));
assert.equal(junk.getItem("uwugames.playerId"), fresh);
assert.equal(PROTOCOL_VERSION, 2);

// A kick bans the hidden id; a new peer id and a new seat do not get round it.
// The real Host connection handler is driven with a fake Peer.
const HID = "11111111-2222-3333-4444-555555555555";
const handlers = {};
class FakePeer {
  constructor() {
    this.destroyed = false;
  }
  on(event, fn) {
    handlers[event] = fn;
  }
  destroy() {}
}
globalThis.window = { Peer: FakePeer };
const mkLink = (peer, seat, hid) => {
  const out = [];
  const onceOpen = [];
  return {
    peer,
    metadata: { seat, hid, name: "Cy" },
    out,
    on: (ev, fn) => ev === "open" && onceOpen.push(fn),
    open: true,
    send: (m) => out.push(m.type),
    close: () => out.push("close"),
    fireOpen: () => onceOpen.forEach((f) => f()),
  };
};
const host2 = new Host({ maxGuests: 4 });
await host2.start("ABCDEF");
const l1 = mkLink("peerC", "seatCCCCCCCC", HID);
host2.links.set("peerC", l1);
assert.equal(host2.kick("peerC"), true);
assert.deepEqual(host2.bannedIds(), [HID]);
const l2 = mkLink("peerNEW", "seatNEWNEWNEW", HID);
handlers.connection(l2);
l2.fireOpen();
assert.deepEqual(l2.out, ["kicked", "close"], "refused with a new peer id and seat");
assert.equal(host2.links.size, 0);
// A guest without a valid id, or with a different one, still joins.
const l3 = mkLink("peerD", "seatDDDDDDDD", "bad id!");
handlers.connection(l3);
const l4 = mkLink("peerE", "seatEEEEEEEE", "99999999-2222-3333-4444-555555555555");
handlers.connection(l4);
assert.equal(l3.out.length + l4.out.length, 0);

// The bans survive a host reload that reopens the same code, and are dropped
// for a new game.
const sess = (() => {
  const m = mem();
  return { get: (k) => m.getItem(k), set: (k, v) => m.setItem(k, v), remove: (k) => m.removeItem(k) };
})();
saveBannedIds(sess, host2.bannedIds());
assert.deepEqual(JSON.parse(sess.get("mrttrivia.bannedPids")), [HID]);
const host3 = new Host({ maxGuests: 4 });
host3.banIds(loadBannedIds(sess));
await host3.start("ABCDEF");
const l5 = mkLink("peerF", "seatFFFFFFFF", HID);
handlers.connection(l5);
l5.fireOpen();
assert.deepEqual(l5.out, ["kicked", "close"], "bans restored after a reload");
saveBannedIds(sess, []);
assert.deepEqual(loadBannedIds(sess), []);
sess.set("mrttrivia.bannedPids", "not json");
assert.deepEqual(loadBannedIds(sess), []);

console.log("chat ok: filter, links, cap, rate limit, host relay, kick and hidden id behave");
