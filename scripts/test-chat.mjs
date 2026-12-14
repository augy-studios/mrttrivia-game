// Chat: the word filter, link stripping, length cap and rate limit the host
// applies to every message before relaying it, the host relay decisions, and
// kicking a guest. No DOM and no network: p2p.js only touches the window when
// a connection is opened, and the links here are fakes.
import assert from "node:assert/strict";
import { CHAT_MAX, cleanChat, makeRateLimit } from "../main-site/js/chat-core.js";
import { makeBanList, makeChatRelay } from "../main-site/js/chat-relay.js";
import { Host } from "../main-site/js/p2p.js";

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

console.log("chat ok: filter, links, cap, rate limit, host relay and kick behave");
