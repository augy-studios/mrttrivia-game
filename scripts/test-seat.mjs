// The host's seat decision: a stranger never takes a held seat.
import assert from "node:assert/strict";
import { seatDecision } from "../main-site/js/p2p.js";

const d = (maxGuests, heldSeats, seat, reserved) => seatDecision({ maxGuests, heldSeats, seat, reserved });

assert.equal(d(1, [], "AAAAAAAA"), "seat");
assert.equal(d(1, ["AAAAAAAA"], "AAAAAAAA"), "seat"); // same seat: reconnect
assert.equal(d(1, ["AAAAAAAA"], "BBBBBBBB"), "full"); // third device
assert.equal(d(1, ["AAAAAAAA"], null), "full"); // old build, no seat
assert.equal(d(1, [], "BBBBBBBB", "AAAAAAAA"), "full"); // seat held while the link is down
assert.equal(d(1, [], "AAAAAAAA", "AAAAAAAA"), "seat");
assert.equal(d(1, [], null, "AAAAAAAA"), "full");
assert.equal(d(1, [], "BBBBBBBB", null), "seat"); // nothing held yet
assert.equal(d(3, ["A", "B", "C"], "B"), "seat"); // reclaims its own seat
assert.equal(d(3, ["A", "B", "C"], "D"), "full");
assert.equal(d(3, ["A", "B"], "D"), "seat");
console.log("seat ok");
