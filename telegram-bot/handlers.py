"""Commands, buttons, the name prompt, settings, and the timeout scheduler.

One game card per chat, redrawn in place: question, answer and fact, next
question, and at the end the score with its leaderboard buttons. A new game
deletes the old card or, with tidy chat off, leaves it without its buttons.
"""

from __future__ import annotations

import asyncio
import logging
import time
from collections import defaultdict

from telethon import Button

import db
import reply as r
import views
from api import ApiError, GameApi

log = logging.getLogger("bot.handlers")

GONE = {"run_not_found", "run_over", "run_expired", "question_not_found"}

NAME_PROMPT = (
    "Send the name to show on the leaderboard, up to 20 characters. "
    "Names are shared: anyone who picks the same one shares its entry."
)

TICK_S = 20


class Game:
    def __init__(self, client, conn, api: GameApi, config) -> None:
        self.client = client
        self.conn = conn
        self.api = api
        self.config = config
        self.locks: defaultdict[int, asyncio.Lock] = defaultdict(asyncio.Lock)
        # user_id -> Telegram first name, cleaned. Memory only: every action
        # starts from one of the user's own updates, which fills it again.
        self.first_names: dict[int, str | None] = {}

    def button(self, kind: str, label: str, **payload):
        return Button.inline(label, db.register_button(self.conn, kind, **payload))

    async def remember_sender(self, event) -> None:
        try:
            sender = await event.get_sender()
        except Exception as err:  # noqa: BLE001 - no default name is the worst of it
            log.info("could not read the sender of %s: %r", event.chat_id, err)
            return
        self.first_names[event.sender_id] = views.clean_name(getattr(sender, "first_name", None))

    def settings(self, user_id: int) -> dict:
        """Saved settings. A leaderboard name never set, or cleared, is the
        user's Telegram first name; `name_is_default` says which it is."""
        prefs = db.get_settings(self.conn, user_id)
        prefs["name_is_default"] = not prefs["name"]
        if not prefs["name"]:
            prefs["name"] = self.first_names.get(user_id)
        return prefs

    async def send(self, chat_id: int, built) -> int | None:
        rich, buttons = built
        return r.sent_message_id(await r.send_rich_message(self.client, chat_id, rich, buttons))

    async def retire_card(self, chat_id: int, user_id: int, msg_id: int | None) -> None:
        """An old card goes, or with tidy chat off, stays without its buttons."""
        if not msg_id:
            return
        try:
            if self.settings(user_id)["tidy_chat"]:
                await self.client.delete_messages(chat_id, [msg_id])
            else:
                await r.set_buttons_at(self.client, chat_id, msg_id, None)
        except Exception as err:  # noqa: BLE001 - its buttons already refuse a finished game
            log.info("could not retire %s in %s: %r", msg_id, chat_id, err)

    async def api_failed(self, chat_id: int, err: ApiError) -> None:
        if err.code == "run_expired":
            db.clear_game(self.conn, chat_id)
            await self.client.send_message(chat_id, "That game timed out after an hour. Send /play for another.")
        elif err.code in GONE:
            db.clear_game(self.conn, chat_id)
            await self.client.send_message(chat_id, "That game is over. Send /play for another.")
        elif err.status == 429 and err.message:
            await self.client.send_message(chat_id, err.message)
        else:
            log.warning("api error %s %s: %s", err.status, err.code, err.message)
            await self.client.send_message(chat_id, "The game server did not answer. Try again in a moment.")

    # A game, each step under the chat's lock.

    async def start_game(self, chat_id: int, user_id: int) -> None:
        db.clear_prompt(self.conn, chat_id)
        run = await self.api.new_run(user_id)
        q = await self.api.new_question(user_id, run["run_id"])
        old = db.get_game(self.conn, chat_id)
        if old:
            await self.retire_card(chat_id, user_id, old["msg_id"])
        msg_id = await self.send(chat_id, views.question_card(q, self.button, user_id, run["run_id"]))
        db.set_game(self.conn, chat_id, user_id, run["run_id"], msg_id, {"question": q})

    async def auto_submit(self, user_id: int, run_id: str) -> tuple[dict | None, str | None]:
        """With automatic adding on, a finished game goes on the leaderboard
        at once. Returns what was submitted, or a note saying why not."""
        prefs = self.settings(user_id)
        if not (prefs["auto_submit"] and prefs["name"]):
            return None, None
        try:
            return await self.api.submit(run_id, prefs["name"]), None
        except ApiError as err:
            which = "Telegram name" if prefs["name_is_default"] else "saved name"
            if err.status == 400:
                return None, f"Your {which} was refused, so this game was not added. Set another in /settings."
            if err.status == 409 and err.message:
                return None, err.message
            return None, "This game could not be added automatically. Try the button."

    async def answer(self, event, game, payload: dict) -> None:
        state = db.state_of(game)
        q = state.get("question")
        if not q or q["question_id"] != payload["question_id"] or "result" in state:
            await event.answer("That question has been answered.")
            return
        try:
            result = await self.api.answer(game["user_id"], q["question_id"], payload["index"])
        except ApiError:
            await event.answer()
            raise
        await event.answer("Right" if result["correct"] else "Not quite")
        rich, buttons = views.answered_card(q, result, self.button, game["user_id"], game["run_id"])
        await r.edit_rich_message(self.client, event, rich, buttons)
        state = {"question": q, "result": result}
        if result["finished"]:
            submitted, note = await self.auto_submit(game["user_id"], game["run_id"])
            if submitted:
                state["submitted"] = submitted
            if note:
                state["note"] = note
        db.set_state(self.conn, event.chat_id, state)

    async def next_question(self, event, game) -> None:
        await event.answer()
        q = await self.api.new_question(game["user_id"], game["run_id"])
        rich, buttons = views.question_card(q, self.button, game["user_id"], game["run_id"])
        await r.edit_rich_message(self.client, event, rich, buttons)
        db.set_state(self.conn, event.chat_id, {"question": q})

    async def results(self, event, game) -> None:
        """The score. Already added, if automatic adding did it; otherwise the
        buttons to add it."""
        await event.answer()
        state = db.state_of(game)
        result = state.get("result")
        if not result or not result["finished"]:
            return
        user_id = game["user_id"]
        if state.get("submitted"):
            built = views.submitted_card(result, state["submitted"], self.button, user_id)
        else:
            name = self.settings(user_id)["name"]
            built = views.results_card(result, self.button, user_id, game["run_id"], name, state.get("note"))
        await r.edit_rich_message(self.client, event, *built)

    async def submit_name(self, chat_id: int, user_id: int, run_id: str, name: str, event=None) -> None:
        """Adds a finished game under a name. From the card's own button the
        card is redrawn in place; after a typed name the result comes as a
        new card and the old one is retired. A refused name asks again. Any
        name that goes through becomes the remembered one, except the
        Telegram name, which stays a default that follows the account."""
        try:
            submitted = await self.api.submit(run_id, name)
        except ApiError as err:
            if err.status == 400:
                db.set_prompt(self.conn, chat_id, "submit", run_id)
                await self.client.send_message(chat_id, f"{err.message or 'That name will not work.'} Send another.")
                return
            db.clear_prompt(self.conn, chat_id)
            await self.client.send_message(chat_id, err.message or "Could not add that game.")
            return
        db.clear_prompt(self.conn, chat_id)
        prefs = self.settings(user_id)
        if not (prefs["name_is_default"] and submitted["name"] == prefs["name"]):
            db.save_settings(self.conn, user_id, name=submitted["name"])

        game = db.get_game(self.conn, chat_id)
        result = db.state_of(game).get("result") if game and game["run_id"] == run_id else None
        if result is None:
            await self.send(chat_id, (views.submitted_line(submitted), [[self.button("play", "Play again", user_id=user_id)]]))
            return
        built = views.submitted_card(result, submitted, self.button, user_id)
        if event is not None:
            await r.edit_rich_message(self.client, event, *built)
        else:
            await self.retire_card(chat_id, user_id, game["msg_id"])
            msg_id = await self.send(chat_id, built)
            db.set_game(self.conn, chat_id, user_id, run_id, msg_id, {"result": result, "submitted": submitted})
            return
        db.set_state(self.conn, chat_id, {"result": result, "submitted": submitted})

    async def set_name(self, chat_id: int, user_id: int, name: str) -> None:
        try:
            result = await self.api.check_name(name)
        except ApiError as err:
            if err.status == 400:
                await self.client.send_message(chat_id, f"{err.message or 'That name will not work.'} Send another.")
                return
            raise
        db.clear_prompt(self.conn, chat_id)
        db.save_settings(self.conn, user_id, name=result["name"])
        await self.send(
            chat_id, views.settings_card(self.settings(user_id), self.button, user_id, note=f"Saved {result['name']}.")
        )

    async def leaderboard(self, chat_id: int, user_id: int, board: str = "best", event=None) -> None:
        """A new leaderboard message, or from its own switch button, the same
        message redrawn as the other board."""
        data = await self.api.leaderboard(board)
        rich, buttons = views.leaderboard_card(board, data.get("entries", []), self.button, user_id)
        if event is not None:
            await r.edit_rich_message(self.client, event, rich, buttons)
        else:
            await self.send(chat_id, (rich, buttons))

    # Entry points.

    async def run_locked(self, chat_id: int, action) -> None:
        async with self.locks[chat_id]:
            try:
                await action()
            except ApiError as err:
                await self.api_failed(chat_id, err)

    async def on_command(self, event, name: str) -> None:
        chat_id, user_id = event.chat_id, event.sender_id
        await self.remember_sender(event)
        db.clear_prompt(self.conn, chat_id)

        if name == "start":
            await self.send(chat_id, views.start_card(self.button, user_id, self.config.site_url, self.config.donation_url))
        elif name == "settings":
            await self.send(chat_id, views.settings_card(self.settings(user_id), self.button, user_id))
        elif name == "play":
            await self.run_locked(chat_id, lambda: self.start_game(chat_id, user_id))
        elif name == "leaderboard":
            await self.run_locked(chat_id, lambda: self.leaderboard(chat_id, user_id))

    async def on_text(self, event, text: str) -> None:
        chat_id, user_id = event.chat_id, event.sender_id
        await self.remember_sender(event)
        prompt = db.get_prompt(self.conn, chat_id)
        if prompt is not None and prompt["kind"] == "submit":
            await self.run_locked(chat_id, lambda: self.submit_name(chat_id, user_id, prompt["run_id"], text))
        elif prompt is not None and prompt["kind"] == "setname":
            await self.run_locked(chat_id, lambda: self.set_name(chat_id, user_id, text))
        elif db.get_game(self.conn, chat_id) is not None:
            await event.respond("Tap an answer on the question card. /play starts a new game.")
        else:
            await event.respond("Send /play to start a game.")

    async def on_button(self, event, kind: str, payload: dict) -> None:
        chat_id, user_id = event.chat_id, event.sender_id
        if payload.get("user_id") not in (None, user_id):
            await event.answer("That button belongs to someone else.", alert=True)
            return
        await self.remember_sender(event)

        if kind == "play":
            await event.answer()
            await self.run_locked(chat_id, lambda: self.start_game(chat_id, user_id))
            return
        if kind == "leaderboard":
            await event.answer()
            board = payload.get("board")
            if board in ("best", "total"):
                await self.run_locked(chat_id, lambda: self.leaderboard(chat_id, user_id, board, event))
            else:
                await self.run_locked(chat_id, lambda: self.leaderboard(chat_id, user_id))
            return
        if kind == "setting":
            await self.change_setting(event, user_id, payload)
            return
        if kind == "setname":
            await event.answer()
            db.set_prompt(self.conn, chat_id, "setname")
            await self.client.send_message(chat_id, NAME_PROMPT)
            return

        # Everything else acts on the chat's current game, read under the lock.
        async def act():
            game = db.get_game(self.conn, chat_id)
            if game is None or game["run_id"] != payload.get("run_id"):
                await event.answer("That game is over. Send /play for another.", alert=True)
                return
            if kind == "answer":
                await self.answer(event, game, payload)
            elif kind == "next":
                await self.next_question(event, game)
            elif kind == "results":
                await self.results(event, game)
            elif kind == "submit" and payload.get("name"):
                await event.answer()
                await self.submit_name(chat_id, user_id, game["run_id"], payload["name"], event)
            elif kind == "submit":
                await event.answer()
                db.set_prompt(self.conn, chat_id, "submit", game["run_id"])
                await self.client.send_message(chat_id, NAME_PROMPT)

        await self.run_locked(chat_id, act)

    async def change_setting(self, event, user_id: int, payload: dict) -> None:
        """A toggle on the settings card. The card is redrawn in place."""
        key = payload.get("key")
        prefs = self.settings(user_id)
        if key == "name":
            db.save_settings(self.conn, user_id, name=None)
        elif key in ("auto_submit", "tidy_chat"):
            if key == "auto_submit" and not prefs["name"]:
                await event.answer("Set a leaderboard name first.", alert=True)
                return
            db.save_settings(self.conn, user_id, **{key: not prefs[key]})
        else:
            await event.answer()
            return
        await event.answer("Saved.")
        rich, buttons = views.settings_card(self.settings(user_id), self.button, user_id)
        await r.edit_rich_message(self.client, event, rich, buttons)

    # The timeout. A run cannot be answered or submitted after an hour, so its
    # card is left with only a Play again button then.

    async def expire(self, game) -> None:
        chat_id = game["chat_id"]
        async with self.locks[chat_id]:
            current = db.get_game(self.conn, chat_id)
            if current is None or current["run_id"] != game["run_id"]:
                return
            db.clear_game(self.conn, chat_id)
            if "submitted" in db.state_of(current):
                return
            try:
                await r.set_buttons_at(
                    self.client, chat_id, current["msg_id"],
                    [[self.button("play", "Timed out. Play again", user_id=current["user_id"])]],
                )
            except Exception as err:  # noqa: BLE001 - the API refuses the old buttons anyway
                log.info("could not retire timed out card in %s: %r", chat_id, err)

    async def run_scheduler(self, stopping: asyncio.Event) -> None:
        last_prune = time.time()
        while not stopping.is_set():
            for game in db.expired_games(self.conn, time.time()):
                try:
                    await self.expire(game)
                except Exception:  # noqa: BLE001 - one chat must not stop the rest
                    log.exception("expiry failed for chat %s", game["chat_id"])
            if time.time() - last_prune > 3600:
                db.prune(self.conn)
                last_prune = time.time()
            try:
                await asyncio.wait_for(stopping.wait(), timeout=TICK_S)
            except asyncio.TimeoutError:
                pass
