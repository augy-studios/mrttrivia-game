"""Bot-local SQLite: the button registry, the game card in each chat and when
it times out, the name prompt, and each player's settings.

No game state lives here. Runs, answers and scores are the API's; losing this
file costs old buttons, the timeout tidying and saved settings, never a score.
"""

from __future__ import annotations

import json
import secrets
import sqlite3
import time
from pathlib import Path

BUTTON_TTL_S = 14 * 24 * 3600

# A run can be answered and submitted for an hour after it starts; the API
# refuses both after that. The card is tidied at the same moment.
GAME_TTL_S = 60 * 60

SCHEMA = """
create table if not exists buttons (
    id text primary key,
    kind text not null,
    payload text not null,
    created_at real not null
);
-- The one game card per chat. state is what the card shows, as JSON: the
-- question as the API sent it, and once answered, the answer's result, so
-- the card can be redrawn at each step.
create table if not exists games (
    chat_id integer primary key,
    user_id integer not null,
    run_id text not null,
    msg_id integer not null,
    state text not null,
    expires_at real not null
);
create index if not exists games_expiry on games (expires_at);
-- A leaderboard name the bot is waiting for, typed as the next message.
-- kind is 'submit' (a name for run_id) or 'setname' (a name for settings).
create table if not exists prompts (
    chat_id integer primary key,
    kind text not null,
    run_id text,
    expires_at real not null
);
-- One row per Telegram user, created on first change. Missing means defaults.
create table if not exists settings (
    user_id integer primary key,
    name text,
    auto_submit integer not null default 0,
    tidy_chat integer not null default 1
);
"""


def connect(path: Path) -> sqlite3.Connection:
    conn = sqlite3.connect(path, isolation_level=None)
    conn.row_factory = sqlite3.Row
    conn.execute("pragma journal_mode=wal")
    conn.executescript(SCHEMA)
    prune(conn)
    return conn


def prune(conn) -> None:
    conn.execute("delete from buttons where created_at < ?", (time.time() - BUTTON_TTL_S,))
    conn.execute("delete from prompts where expires_at < ?", (time.time(),))


# Buttons. The callback data is an opaque id; what it means is a row here,
# so a button survives restarts and cannot be forged by editing its data.


def register_button(conn, kind: str, **payload) -> bytes:
    button_id = secrets.token_urlsafe(9)
    conn.execute(
        "insert into buttons (id, kind, payload, created_at) values (?, ?, ?, ?)",
        (button_id, kind, json.dumps(payload), time.time()),
    )
    return f"b:{button_id}".encode()


def read_button(conn, data: bytes) -> tuple[str, dict] | None:
    raw = data.decode("utf-8", "replace")
    if not raw.startswith("b:"):
        return None
    row = conn.execute("select kind, payload from buttons where id = ?", (raw[2:],)).fetchone()
    return (row["kind"], json.loads(row["payload"])) if row else None


# The game card in each chat.


def set_game(conn, chat_id: int, user_id: int, run_id: str, msg_id: int, state: dict) -> None:
    conn.execute(
        """insert into games (chat_id, user_id, run_id, msg_id, state, expires_at)
           values (?, ?, ?, ?, ?, ?)
           on conflict (chat_id) do update set user_id = excluded.user_id, run_id = excluded.run_id,
             msg_id = excluded.msg_id, state = excluded.state, expires_at = excluded.expires_at""",
        (chat_id, user_id, run_id, msg_id, json.dumps(state), time.time() + GAME_TTL_S),
    )


def set_state(conn, chat_id: int, state: dict) -> None:
    conn.execute("update games set state = ? where chat_id = ?", (json.dumps(state), chat_id))


def get_game(conn, chat_id: int):
    return conn.execute("select * from games where chat_id = ?", (chat_id,)).fetchone()


def state_of(game) -> dict:
    return json.loads(game["state"]) if game else {}


def clear_game(conn, chat_id: int) -> None:
    conn.execute("delete from games where chat_id = ?", (chat_id,))


def expired_games(conn, now: float):
    return conn.execute("select * from games where expires_at <= ?", (now,)).fetchall()


# The name prompt: the next plain message is a leaderboard name.

PROMPT_TTL_S = 10 * 60


def set_prompt(conn, chat_id: int, kind: str, run_id: str | None = None) -> None:
    conn.execute(
        "insert or replace into prompts (chat_id, kind, run_id, expires_at) values (?, ?, ?, ?)",
        (chat_id, kind, run_id, time.time() + PROMPT_TTL_S),
    )


def get_prompt(conn, chat_id: int):
    """The waiting prompt, or None. Left in place until the caller clears it,
    so a refused name can be tried again."""
    row = conn.execute("select kind, run_id, expires_at from prompts where chat_id = ?", (chat_id,)).fetchone()
    if not row or row["expires_at"] < time.time():
        clear_prompt(conn, chat_id)
        return None
    return row


def clear_prompt(conn, chat_id: int) -> None:
    conn.execute("delete from prompts where chat_id = ?", (chat_id,))


# Settings.

DEFAULTS = {"name": None, "auto_submit": False, "tidy_chat": True}
_BOOLEANS = ("auto_submit", "tidy_chat")


def get_settings(conn, user_id: int) -> dict:
    row = conn.execute("select * from settings where user_id = ?", (user_id,)).fetchone()
    if row is None:
        return dict(DEFAULTS)
    out = {key: row[key] for key in DEFAULTS}
    for key in _BOOLEANS:
        out[key] = bool(out[key])
    return out


def save_settings(conn, user_id: int, **changes) -> dict:
    unknown = set(changes) - set(DEFAULTS)
    if unknown:
        raise ValueError(f"unknown settings: {unknown}")
    current = get_settings(conn, user_id)
    current.update(changes)
    # No saved name is fine even with automatic adding on: the bot falls back
    # to the platform name, and skips adding when there is none usable.
    conn.execute(
        """insert into settings (user_id, name, auto_submit, tidy_chat)
           values (:user_id, :name, :auto_submit, :tidy_chat)
           on conflict (user_id) do update set name = excluded.name, auto_submit = excluded.auto_submit,
             tidy_chat = excluded.tidy_chat""",
        {"user_id": user_id, **{k: int(v) if k in _BOOLEANS else v for k, v in current.items()}},
    )
    return current
