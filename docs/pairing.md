# Play together: pairing in MRT Trivia

Phones join a game on another screen over a WebRTC data channel, built to
`STUN-p2p-spec.md` and its relay retrofit `CFTURN-p2p-spec.md` in this folder.
Read those first. This file says what MRT Trivia does with them.

## Two modes

The host opens **Play together** (the topbar button) on the big screen and
picks one:

| Mode | Seats | What the phone does |
| --- | --- | --- |
| **Phone as controller** | 1 | Mirrors the host's normal game: the question, the four answers, the fact. A tap on the phone answers on the host. The host's own game, run and leaderboard submit are unchanged. |
| **Party** | up to 8 players | Everyone answers the same question on their own phone, against the clock. The host plays too by default (lobby toggle "You: Play / Just show the screen"), using one of the 8 seats, so 7 phones; "Just show the screen" allows 8 phones. Online matches always have the host playing. The host screen shows the question, who has answered, then the answer, the fact and the standings. |

**Online matches are ranked; manual parties stay off the leaderboard.** In an online match every player has a run of its own (see Online matches in the README); the snapshot carries `race` (the match id, or null when it is unranked) and a phone uses it to join and answer on the server. What follows is how a manual party, and the on screen standings of a match, are scored.

**Party games stay off the leaderboard.** The server scores one run per
`client_key`, and a party is several players on one host. The host plays one
server run to get questions, answers it once per question to learn the right
answer and its fact, and scores each player itself with the server's rule:
100 for a right answer plus up to 50 for speed, all of it inside 5 s of the
question appearing on the host, none after 20 s. A question closes when every
connected player has answered or after 20 s.

## Files

| Path | What it is |
| --- | --- |
| `main-site/js/p2p.js` | The spec's module: codes, PeerJS loading, `Host`, `Guest`, the relay fetch. |
| `main-site/js/host.js` | The host: the Play together modal, the controller bridge to `game.js`, the party game. |
| `main-site/join.html`, `main-site/js/join.js`, `main-site/css/join.css` | The guest page, `/join?id=CODE`. |
| `main-site/js/qrcode.js` | Vendored QR encoder (qrcode-generator 1.4.4, MIT) with a `qrSvg(text)` helper. |
| `main-site/api/turn.js` | Cloudflare TURN credentials for a guest's relay attempt. |

## Codes and storage

`PEER_PREFIX` is `mrttrivia-`. Codes are six characters from
`BCDFGHJKLMNPQRSTVWXYZ23456789`.

| Key | Where | Holds |
| --- | --- | --- |
| `mrttrivia.hostCode` | local storage, host | The code, reused after a reload. |
| `mrttrivia.hostMode` | local storage, host | `controller` or `party` while hosting; absent when not. A reload resumes hosting in that mode. |
| `mrttrivia.lastCode` | local storage, guest | The last code joined. |
| `mrttrivia.match` | session storage, either | The online match this tab is in: `role` (host or guest), `code`, players, settings, `at`. Ignored after 15 minutes. A ranked match also stores the host's `ranked` state (`race`, `run`, question, scores). A reload reopens it: the host on that code with the same ranked run, a guest by rejoining it and asking for its own run again. Cleared on leaving, removal or a failed rejoin. |
| `mrttrivia.seat` | local storage, guest | A random seat id (`[A-Za-z0-9_-]{8,40}`), sent in `metadata.seat`, so a reload keeps the party seat and score. |
| `mrttrivia.guestName` | local storage, guest | The name typed on the join page; ahead of the leaderboard name next time. |
| `mrttrivia.relayCode` | session storage, guest | The code that last needed the relay, so a reconnect skips the direct attempt. |

The guest's party name is sent as `metadata.name` and comes from the saved
leaderboard name in `mrttrivia.settings` when there is one.

## Protocol, version 3

Plain JSON-able objects with a `type`. Unknown types are ignored. Every
field is checked by the receiver; received strings never go into
`innerHTML` unescaped.

### Guest to host

| Message | Meaning |
| --- | --- |
| `{ type: "hello", v: 3, hid }` | Sent on open. `hid` is the hidden player id (`js/player-id.js`), only ever sent here, never in the connect metadata (which the signalling server sees). The host holds a link as pending until its hello arrives, refuses a banned peer id, seat or `hid` with `kicked` before any seat is taken, answers a wrong `v` with `old` and closes a link with no hello after 10 s. Then it answers with a `state`. |
| `{ type: "input", action: "answer", index, q }` | Answer option `index` (0 to 3) of question `q` (the `q` from the last `state`). Ignored if `q` is not the open question, or the player already answered. |
| `{ type: "input", action: "next" }` | Controller only: the host's Next question / See your score. |
| `{ type: "input", action: "again" }` | Controller only: Play again on the result screen. |
| `{ type: "ping" }` | Sent every second. The host drops a guest it has not heard from for 6 s. |
| `{ type: "chat", text }` | Party only. Raw text; the host cleans (`chat-core.js`), rate limits (3 per 5 s per player) and relays it. |
| `{ type: "bye" }` | Leaving on purpose. Controller: the host retires its code and publishes a fresh one. Party: the seat is freed. |

### Host to guest

| Message | Meaning |
| --- | --- |
| `{ type: "state", t, ...view }` | A full snapshot, 20 a second and on every change. `t` is the host's `Date.now()`. |
| `{ type: "full" }` | No seat left. |
| `{ type: "chat", from, name, text, mine }` | A cleaned chat line. `from` is a per session chat id (never the seat), `name` comes from the host's player list, `mine` is true on the sender's own copy. Never stored. Old guests ignore unknown types, so the protocol version is unchanged. |
| `{ type: "chatSlow" }` | Only to a sender over the rate limit. |
| `{ type: "kicked" }` | The host removed this guest (also sent to a removed guest that comes back: its peer id and seat are refused for the session). The host then closes the link. |
| `{ type: "old" }` | The guest's `v` is not this host's; the guest asks for a reload. |

### `state` in controller mode

```js
{
  type: "state", t, mode: "controller",
  phase: "loading" | "question" | "outcome" | "result" | "notice",
  q,                 // the server's question id (a UUID string), or null
  index, total,      // "Question 3 of 10"
  score,             // run score so far
  prompt, options,   // strings; options has 4
  chosen,            // index picked, or null
  answer,            // right index once answered, else null
  correct, points,   // after answering
  verdict, fact,     // after answering
  finished,          // the last question is answered
  notice,            // phase "notice": the text the host shows
  result: { score, correct, total } | null, // phase "result"
}
```

### `state` in party mode

Sent to each guest separately, with their own `you`.

```js
{
  type: "state", t, mode: "party",
  phase: "lobby" | "question" | "reveal" | "final",
  race,              // uuid of the ranked match, or null (unranked, and always in a manual party)
  q, index, total, prompt, options,
  left,              // ms left on the question clock (phase "question"); 0 while it closes
  answer, fact,      // phase "reveal" and later, else null
  players: [ { name, score, answered, connected, you } ], // by score, highest first
  you: { name, score, rank, chosen, correct, points },
}
```

While the host waits on the server for the next question, phones stay on
`lobby` or `reveal`.

## Statuses the guest shows

The spec's set, plus `relay: true` on the relay attempt. `connecting` with
`relay` reads "Trying another route...", `connected` with `relay` adds a
small "via relay" badge. `unreachable` is shown only after the relay attempt,
or when the relay is unavailable.
