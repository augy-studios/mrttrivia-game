"""Bot-local SQLite: the button registry, and the game card per player per
channel with when it times out.

No game state lives here. Runs, answers and scores are the API's; losing this
file costs old buttons and the timeout tidying, never a score.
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
-- One game card per player per channel: a server channel can hold several
-- players' games at once. state is what the card shows, as JSON.
create table if not exists games (
    channel_id integer not null,
    user_id integer not null,
    run_id text not null,
    msg_id integer not null,
    state text not null,
    expires_at real not null,
    primary key (channel_id, user_id)
);
create index if not exists games_expiry on games (expires_at);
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


# Buttons. The custom id is opaque; what it means is a row here, so a button
# survives restarts and cannot be forged by editing its id.

CUSTOM_ID_PATTERN = r"b:(?P<id>[A-Za-z0-9_-]{8,32})"


def register_button(conn, kind: str, **payload) -> str:
    button_id = secrets.token_urlsafe(9)
    conn.execute(
        "insert into buttons (id, kind, payload, created_at) values (?, ?, ?, ?)",
        (button_id, kind, json.dumps(payload), time.time()),
    )
    return f"b:{button_id}"


def read_button(conn, button_id: str) -> tuple[str, dict] | None:
    row = conn.execute("select kind, payload from buttons where id = ?", (button_id,)).fetchone()
    return (row["kind"], json.loads(row["payload"])) if row else None


# The game cards.


def set_game(conn, channel_id: int, user_id: int, run_id: str, msg_id: int, state: dict) -> None:
    conn.execute(
        """insert into games (channel_id, user_id, run_id, msg_id, state, expires_at)
           values (?, ?, ?, ?, ?, ?)
           on conflict (channel_id, user_id) do update set run_id = excluded.run_id,
             msg_id = excluded.msg_id, state = excluded.state, expires_at = excluded.expires_at""",
        (channel_id, user_id, run_id, msg_id, json.dumps(state), time.time() + GAME_TTL_S),
    )


def set_state(conn, channel_id: int, user_id: int, state: dict) -> None:
    conn.execute(
        "update games set state = ? where channel_id = ? and user_id = ?", (json.dumps(state), channel_id, user_id)
    )


def get_game(conn, channel_id: int, user_id: int):
    return conn.execute("select * from games where channel_id = ? and user_id = ?", (channel_id, user_id)).fetchone()


def state_of(game) -> dict:
    return json.loads(game["state"]) if game else {}


def clear_game(conn, channel_id: int, user_id: int) -> None:
    conn.execute("delete from games where channel_id = ? and user_id = ?", (channel_id, user_id))


def expired_games(conn, now: float):
    return conn.execute("select * from games where expires_at <= ?", (now,)).fetchall()
