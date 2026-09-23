# telegram-bot

The Telegram client for MRT Trivia. Telethon, private chats only.
First-time BotFather setup is in [`setup.md`](setup.md).

## Running it

On the VPS, in your own tmux session, from this directory:

```bash
python3 -m venv .venv
. .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env   # then fill it in
python bot.py
```

A second copy is refused while one is running (exit status 3, naming the pid).
Exit status 2 means the environment is incomplete, with every missing
variable listed.

## How it plays

- `/play` sends one game card: "Question 1 of 10", the question, and the four
  answers as buttons, one per row.
- Tapping an answer redraws the same card: right or not, the right answer,
  the points, and a fact about it. A toast says "Right" or "Not quite".
- Next question redraws it again. After the tenth, See your score shows the
  total with `Add as NAME` and Another name. NAME is the saved leaderboard
  name or, until one is saved, the player's Telegram first name, with emoji
  and symbols dropped and cut to 20 characters. With no usable name the card
  offers Add to leaderboard instead. Another name asks for a name in the next
  message, and a refused name asks again. A typed name is remembered in the
  Telegram name's place; the Telegram name is never saved, so it follows the
  account.
- With automatic adding on, the game goes on the leaderboard as the tenth
  answer is recorded, and See your score shows where it stands.
- A new `/play` deletes the old card (or, with old card removal off, leaves
  it without buttons).
- A run cannot be answered or added to the leaderboard after an hour. The
  scheduler finds cards past that and leaves them with only a Play again
  button.
- `/leaderboard` sends the top ten on the best score board, with a button
  that redraws it in place as the total points board and back.
- `/settings` holds the leaderboard name and two switches, each redrawn in
  place when pressed:

| Setting | Default | What it does |
|---|---|---|
| Leaderboard name | Telegram first name | Filled in by every successful submit under a typed name; can be changed (checked by the API) or cleared back to the Telegram name. |
| Add finished games automatically | off | Submits every finished game under the leaderboard name. Needs a usable name, saved or from Telegram. |
| Remove old game cards | on | Off leaves old cards in the chat without their buttons, instead of deleting them. |

MRT Station Guesser's other two settings, the hint check and map colours,
have nothing to apply to here.

## What lives where

| | |
|---|---|
| Runs, questions, answers, scores | The API, in Supabase. The bot has no Supabase key and never sees an answer before it is given. |
| Buttons, the game card per chat and its timeout, name prompts, settings | `bot.sqlite3`, local and gitignored. |

Buttons carry an opaque id looked up in SQLite, so they keep working across
restarts and cannot be forged. Losing `bot.sqlite3` costs old buttons, the
timeout tidying and everyone's settings, never a score. Back it up with the
rest of the VPS if the settings matter.

## Files

| File | What it does |
|---|---|
| `bot.py` | Entry point: config, lock, Telethon, routing, the scheduler task. |
| `handlers.py` | Commands, buttons, the name prompt and the timeout scheduler. |
| `views.py` | Card builders, as rich message plus buttons. |
| `reply.py` | Telegram Rich Messages, per `telethon-richmessage-retrofit.md`. |
| `commands.py` | The command list. `python commands.py` prints it for BotFather. |
| `api.py` | The game API client. The same file as the Discord bot's. |
| `db.py` | SQLite. |
| `config.py` | Environment variables. |
| `lock.py` | One instance at a time. |

## Rich messages

Structured replies (`/start`, the game card at every step, the leaderboard)
go out as native Telegram Rich Messages with a plain text fallback, through
raw `SendMessageRequest` and `EditMessageRequest` in `reply.py`. One-line
notices (the name prompt, "Send /play to start a game.", errors) stay plain.
A refused rich send falls back to the plain text and logs
`rich send failed, falling back`; on a current client that line should never
appear. There is no inline mode, so no inline results.

## Checking it by hand

1. `/start`: how to play, a scoring table, the leaderboard rules, the command
   table and what is stored, rendered natively. It is the help; there is no
   `/help`, and typing it points back to `/start`. "Play in the browser"
   opens the site.
2. `/play`: a card with the question and four buttons.
3. Tap a wrong answer: the card says so, names the right one, and shows a
   fact. Next question: the card becomes question 2.
4. Tap a right answer within five seconds: +150. Wait twenty seconds on the
   next one before answering right: +100.
5. After question 10, See your score: `Add as FIRSTNAME`, Another name, Play
   again, Leaderboard.
6. Another name, send a rude name (refused, asks again), then a good one: a
   new card with both ranks, and the old card is removed. `/settings` now
   shows that name; Use Telegram name goes back to the first name.
7. `/leaderboard`: the best score table. Total points: the same message
   becomes the total table.
8. `/settings`: set a name, turn on automatic adding, and finish a game: See
   your score says it was added. Turn off old card removal and `/play`: the
   old card stays, without buttons.
9. Press an answer button on an old card: "That question has been answered."
10. Restart the bot and press Play on an old card: it still works.
11. Start a second copy: refused with the first one's pid.
