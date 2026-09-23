# discord-bot

The Discord client for MRT Trivia. discord.py with slash commands,
installable on a server or on a user account, and usable in servers, the
bot's direct messages, and other DMs and group DMs. First-time Developer
Portal setup is in [`setup.md`](setup.md).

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
Exit status 2 means the environment is incomplete or Discord refused the
token.

## How it plays

- `/play` posts one game card: "Question 1 of 10", the question, and the four
  answers as buttons. Several players can each have a game in one channel;
  a card's buttons only answer to the player who started it.
- Pressing an answer redraws the same card: the options with the right one
  marked and yours struck through if it was wrong, the points, and a fact.
  Next question redraws it again, so a whole game is one message.
- After the tenth, See your score shows the total with `Add as NAME` and
  Another name. NAME is the saved leaderboard name or, until one is saved,
  the player's Discord display name with emoji and symbols dropped, cut to 20
  characters. Another name opens a name box; a refused name says why, only to
  the player. A typed name is remembered in the display name's place.
- With automatic adding on, the game goes on the leaderboard as the tenth
  answer is recorded, and See your score shows where it stands.
- A new `/play` deletes the old card (or, with old card removal off, leaves
  it without buttons). Where the bot is not in the channel (a user install),
  it does that through the token of the command that sent the old card,
  which lasts 15 minutes; an older card there is left as it is.
- A run cannot be answered or added to the leaderboard after an hour. The
  scheduler finds cards past that and leaves them with only a Play again
  button, where the bot is in the channel.
- `/leaderboard` posts the top ten on the best score board, with a button
  that redraws it in place as the total points board and back. `/settings`
  answers only the asker; `/help` does too, everywhere but the bot's own DM.
- `/settings` holds the same three settings as the Telegram bot: the
  leaderboard name (set in a name box, or Use Discord name to clear it),
  Add finished games automatically (off), and Remove old game cards (on).
  MRT Station Guesser's hint check and map colours have nothing to apply to
  here.

## What lives where

| | |
|---|---|
| Runs, questions, answers, scores | The API, in Supabase. The bot has no Supabase key and never sees an answer before it is given. |
| Buttons, the game card per player per channel (with the token that can edit it) and its timeout, settings | `bot.sqlite3`, local and gitignored. |

Buttons carry an opaque `b:<id>` custom id looked up in SQLite and matched by
a `DynamicItem`, so they keep working across restarts and cannot be forged.
Losing `bot.sqlite3` costs old buttons, the timeout tidying and everyone's
settings, never a score.

## Files

| File | What it does |
|---|---|
| `bot.py` | Entry point: config, lock, the client, slash commands, the scheduler task. |
| `handlers.py` | Commands, buttons, the name box and the timeout scheduler. |
| `views.py` | Card builders, as embed plus rows of buttons. |
| `buttons.py` | The registry button every card uses. |
| `commands.py` | The command list. |
| `api.py` | The game API client. The same file as the Telegram bot's. |
| `db.py` | SQLite. |
| `config.py` | Environment variables. |
| `lock.py` | One instance at a time. |

## Checking it by hand

1. `/help`: how to play, scoring, the leaderboard, the commands, and what is
   stored. In a server only you see it. There is no `/start`.
2. `/play`: a card with the question and four buttons.
3. Press a wrong answer: the same card now marks the right one, strikes
   yours, and shows a fact. Next question: the card becomes question 2.
4. Have someone else press a button on your card: they are told it is yours.
5. After question 10, See your score: `Add as DISPLAYNAME`, Another name,
   Play again, Leaderboard.
6. Another name, type a rude name (refused), then a good one: the card shows
   both ranks, and `/settings` shows the name.
7. `/leaderboard`: that name on the board. Total points: the same message
   becomes the total table.
8. `/settings`: turn on automatic adding and finish a game: See your score
   says it was added. Turn off old card removal and `/play`: the old card
   stays, without buttons.
9. Install the app to your account and, in a DM with a friend (or a server
   without the bot), type `/`: the commands are listed. `/play` there and
   play a game through; `/play` again within 15 minutes removes the old card.
10. Restart the bot and press Play on an old card: it still works.
11. Start a second copy: refused with the first one's pid.
