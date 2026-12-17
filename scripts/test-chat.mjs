// Chat: the word filter, link stripping, length cap and rate limit the host
// applies to every message before relaying it, the host relay decisions, and
// kicking a guest. No DOM and no network: p2p.js only touches the window when
// a connection is opened, and the links here are fakes.
import assert from "node:assert/strict";
import { CHAT_MAX, cleanChat, makeRateLimit } from "../main-site/js/chat-core.js";
import { loadBannedIds, makeBanList, makeChatRelay, saveBannedIds } from "../main-site/js/chat-relay.js";
import { getPlayerId, validPlayerId } from "../main-site/js/player-id.js";
import { readFileSync } from "node:fs";
import { Host, HELLO_TIMEOUT_MS, PROTOCOL_VERSION } from "../main-site/js/p2p.js";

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
assert.equal(PROTOCOL_VERSION, 3);
assert.equal(HELLO_TIMEOUT_MS, 10000);

// The hidden id is not in the connect metadata, which the signalling server
// sees; it is only in the hello over the data channel.
const src = (f) => readFileSync(new URL(`../main-site/js/${f}`, import.meta.url), "utf8");
assert.ok(!/connect\([^)]*hid/.test(src("join.js").replace(/\s+/g, " ")), "join.js: no hid in the connect call");
assert.ok(!/metadata\??\.hid|hid:\s*[\w.]+,?\s*name/.test(src("p2p.js") + src("host.js")), "nothing reads or builds hid in metadata");
assert.ok(/type: "hello", v: PROTOCOL_VERSION, hid: getPlayerId\(\)/.test(src("p2p.js")), "the hello carries it");

// The real Host connection handler is driven with a fake Peer and fake links.
// A link is open but has no seat until its hello has passed the ban check.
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
const mkLink = (peer, seat) => {
  const out = [];
  const on = {};
  return {
    peer,
    metadata: { seat, name: "Cy" }, // no hid: metadata is not where it goes
    out,
    on: (ev, fn) => (on[ev] = fn),
    open: true,
    send: (m) => out.push(m.type),
    close: () => out.push("close"),
    fireOpen: () => on.open?.(),
    hello: (extra = {}) => on.data?.({ type: "hello", v: PROTOCOL_VERSION, ...extra }),
    data: (m) => on.data?.(m),
    fireClose: () => on.close?.(),
  };
};
// Join and message events, to see what the app would see.
const watch = (h) => {
  const seen = [];
  h.addEventListener("join", (e) => seen.push(["join", e.detail.id, e.detail.hid]));
  h.addEventListener("message", (e) => seen.push([e.detail.message.type, e.detail.from]));
  h.addEventListener("leave", (e) => seen.push(["leave", e.detail.id]));
  return seen;
};
const join = (h, link, hid) => {
  handlers.connection(link);
  link.fireOpen();
  link.hello(hid ? { hid } : {});
};

const host2 = new Host({ maxGuests: 4 });
const seen2 = watch(host2);
await host2.start("ABCDEF");
const l1 = mkLink("peerC", "seatCCCCCCCC");
handlers.connection(l1);
l1.fireOpen();
assert.equal(host2.links.size, 0, "open, but not seated before its hello");
assert.equal(host2.pending.size, 1);
l1.hello({ hid: HID });
assert.equal(host2.links.size, 1);
assert.equal(host2.pending.size, 0);
assert.deepEqual(seen2, [["join", "peerC", HID], ["hello", "peerC"]], "the join, then its hello, for the app");
assert.equal(host2.kick("peerC"), true);
assert.deepEqual(host2.bannedIds(), [HID], "the id from the hello is what is banned");

// A banned hidden id under a new peer id and a new seat gets no seat, is in
// no list and is told it was removed.
seen2.length = 0;
const l2 = mkLink("peerNEW", "seatNEWNEWNEW");
join(host2, l2, HID);
assert.deepEqual(l2.out, ["kicked", "close"], "refused with a new peer id and seat");
assert.equal(host2.links.size, 0);
assert.equal(host2.pending.size, 0);
assert.deepEqual(seen2, [], "no join, nothing for the app to list");

// It also displaces nobody: a seated guest on the same seat id stays.
const keep = mkLink("peerKeep", "seatKEEPKEEP");
join(host2, keep, "99999999-aaaa-bbbb-cccc-dddddddddddd");
assert.equal(host2.links.size, 1);
seen2.length = 0;
const evil = mkLink("peerEvil", "seatKEEPKEEP");
join(host2, evil, HID);
assert.deepEqual(evil.out, ["kicked", "close"]);
assert.ok(host2.links.get("peerKeep") === keep, "the seated guest was not displaced");
assert.deepEqual(keep.out, [], "and was not dropped");
assert.deepEqual(seen2, []);

// A guest without a valid id, or with a different one, still joins.
const l3 = mkLink("peerD", "seatDDDDDDDD");
join(host2, l3, "bad id!");
const l4 = mkLink("peerE", "seatEEEEEEEE");
join(host2, l4, "99999999-2222-3333-4444-555555555555");
assert.equal(l3.out.length + l4.out.length, 0);
assert.equal(host2.links.size, 3);

// Before the hello nothing else counts, and an old client is never seated.
const l6 = mkLink("peerG", "seatGGGGGGGG");
seen2.length = 0;
handlers.connection(l6);
l6.fireOpen();
l6.data({ type: "input", action: "answer", index: 0, q: "x" });
l6.data({ type: "chat", text: "hi" });
assert.deepEqual(seen2, [], "messages before the hello are not passed on");
assert.equal(host2.links.size, 3);
l6.data({ type: "hello", v: PROTOCOL_VERSION - 1, hid: "99999999-2222-3333-4444-555555555556" });
assert.deepEqual(l6.out, ["old", "close"]);
assert.equal(host2.links.size, 3, "an old client takes no seat");
assert.equal(host2.pending.size, 0);

// A full host answers "full" and the newcomer takes no seat.
const small = new Host({ maxGuests: 1 });
await small.start("ABCDEF");
const s1 = mkLink("peerS1", "seatS1S1S1S1");
join(small, s1, "99999999-2222-3333-4444-555555555557");
const s2 = mkLink("peerS2", "seatS2S2S2S2");
join(small, s2, "99999999-2222-3333-4444-555555555558");
assert.ok(small.links.has("peerS1") && !small.links.has("peerS2"), "one guest: a stranger does not take the seat");
assert.deepEqual(s2.out, ["full", "close"]);
const s3 = mkLink("peerS3", "seatS1S1S1S1");
join(small, s3, "99999999-2222-3333-4444-555555555557");
assert.ok(small.links.has("peerS3") && !small.links.has("peerS1"), "one guest: the same seat replaces its old link");
const big = new Host({ maxGuests: 2 });
await big.start("ABCDEF");
for (const [n, c] of [["1", "a"], ["2", "b"], ["3", "c"]]) join(big, mkLink(`peerB${n}`, `seatBBBBBB${c}${c}`), `99999999-2222-3333-4444-55555555556${n}`);
assert.equal(big.links.size, 2);
assert.equal(big.pending.size, 0, "the third was answered full and closed");

// The same seat coming back on a new peer id replaces its old link.
const again = new Host({ maxGuests: 2 });
await again.start("ABCDEF");
join(again, mkLink("peerO", "seatOOOOOOOO"), "99999999-2222-3333-4444-555555555571");
const r1 = mkLink("peerR1", "seatRRRRRRRR");
join(again, r1, "99999999-2222-3333-4444-555555555570");
const r2 = mkLink("peerR2", "seatRRRRRRRR");
join(again, r2, "99999999-2222-3333-4444-555555555570");
assert.ok(again.links.has("peerR2") && !again.links.has("peerR1"));
assert.equal(again.links.size, 2, "no second seat, even with the host full");

// No hello within 10 seconds: dropped, and closing clears what is waiting.
const realSet = globalThis.setTimeout;
const realClear = globalThis.clearTimeout;
const timers = new Map();
let tick = 0;
let clock = 0;
globalThis.setTimeout = (fn, ms) => {
  timers.set(++tick, { fn, at: clock + ms });
  return tick;
};
globalThis.clearTimeout = (id) => timers.delete(id);
const advance = (ms) => {
  clock += ms;
  for (const [id, t] of [...timers]) if (t.at <= clock) {
    timers.delete(id);
    t.fn();
  }
};
const host4 = new Host({ maxGuests: 4 });
const seen4 = watch(host4);
await host4.start("ABCDEF");
const silent = mkLink("peerQ", "seatQQQQQQQQ");
handlers.connection(silent);
silent.fireOpen();
advance(HELLO_TIMEOUT_MS - 1);
assert.equal(host4.pending.size, 1, "still waiting just before 10 s");
advance(2);
assert.deepEqual(silent.out, ["close"], "dropped after 10 s with no hello");
assert.equal(host4.pending.size, 0);
assert.equal(host4.links.size, 0);
assert.deepEqual(seen4, [], "never joined, never left");
// A hello in time cancels the drop.
const prompt = mkLink("peerW", "seatWWWWWWWW");
join(host4, prompt, "99999999-2222-3333-4444-555555555580");
advance(HELLO_TIMEOUT_MS * 2);
assert.equal(host4.links.size, 1);
assert.ok(!prompt.out.includes("close"));
// Stopping the host closes links still waiting for their hello.
const waiting = mkLink("peerX", "seatXXXXXXXX");
handlers.connection(waiting);
waiting.fireOpen();
assert.equal(host4.pending.size, 1);
host4.close();
assert.equal(host4.pending.size, 0);
assert.ok(waiting.out.includes("close"));
assert.equal(timers.size, 0, "no timer left behind");
globalThis.setTimeout = realSet;
globalThis.clearTimeout = realClear;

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
const l5 = mkLink("peerF", "seatFFFFFFFF");
join(host3, l5, HID);
assert.deepEqual(l5.out, ["kicked", "close"], "bans restored after a reload");
assert.equal(host3.links.size, 0);
saveBannedIds(sess, []);
assert.deepEqual(loadBannedIds(sess), []);
sess.set("mrttrivia.bannedPids", "not json");
assert.deepEqual(loadBannedIds(sess), []);

console.log("chat ok: filter, links, cap, rate limit, host relay, kick and hidden id behave");
