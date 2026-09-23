"""Slash commands, buttons, the name box, and the timeout scheduler.

One game card per player per channel, so a server channel can hold several
players' games at once. The card is redrawn in place at every step:
question, answer and fact, next question, and at the end the score with its
leaderboard buttons. A new game leaves the old card without its buttons.

Every command and button answers Discord within three seconds by deferring
first; the API call and the card follow.
"""

from __future__ import annotations

import asyncio
import logging
import time
from collections import defaultdict

import discord

import db
import views
from api import ApiError, GameApi
from buttons import RegistryButton, make_view

log = logging.getLogger("bot.handlers")

GONE = {"run_not_found", "run_over", "run_expired", "question_not_found"}

TICK_S = 20

# (channel id, user id): whose card, where.
Key = tuple[int, int]


class NameModal(discord.ui.Modal):
    """A leaderboard name for one finished game."""

    name = discord.ui.TextInput(label="Name on the leaderboard", min_length=1, max_length=20)

    def __init__(self, game: "Game", run_id: str) -> None:
        super().__init__(title="Add to the leaderboard", timeout=600)
        self.game = game
        self.run_id = run_id

    async def on_submit(self, interaction: discord.Interaction) -> None:
        await self.game.on_name_modal(interaction, self.run_id, self.name.value)


class Game:
    def __init__(self, client: discord.Client, conn, api: GameApi, config) -> None:
        self.client = client
        self.conn = conn
        self.api = api
        self.config = config
        self.locks: defaultdict[Key, asyncio.Lock] = defaultdict(asyncio.Lock)
        # user_id -> Discord display name, cleaned. Memory only: every action
        # starts from one of the user's own interactions, which fills it again.
        self.display_names: dict[int, str | None] = {}

    def button(self, kind: str, label: str, style=views.GREY, **payload):
        return RegistryButton(db.register_button(self.conn, kind, **payload), label, style)

    def remember(self, user: discord.abc.User) -> None:
        self.display_names[user.id] = views.clean_name(getattr(user, "global_name", None) or user.name)

    @staticmethod
    def key_of(interaction: discord.Interaction) -> Key:
        return (interaction.channel_id, interaction.user.id)

    async def notice(self, interaction: discord.Interaction, text: str) -> None:
        """A one-line answer only the player sees."""
        if interaction.response.is_done():
            await interaction.followup.send(text, ephemeral=True)
        else:
            await interaction.response.send_message(text, ephemeral=True)

    async def edit_card(self, interaction: discord.Interaction, built) -> None:
        """Redraw the card the interaction came from. view=None removes the
        buttons."""
        embed, rows = built
        await interaction.edit_original_response(embed=embed, view=make_view(rows))

    async def retire_card(self, channel_id: int, msg_id: int, rows=None) -> None:
        """An old card stays in the channel, with other buttons or none."""
        message = self.client.get_partial_messageable(channel_id).get_partial_message(msg_id)
        try:
            await message.edit(view=make_view(rows))
        except discord.HTTPException as err:  # a card left behind is harmless
            log.info("could not retire %s in %s: %r", msg_id, channel_id, err)

    async def api_failed(self, key: Key, interaction: discord.Interaction, err: ApiError) -> None:
        if err.code == "run_expired":
            db.clear_game(self.conn, *key)
            await self.notice(interaction, "That game timed out after an hour. Send /play for another.")
        elif err.code in GONE:
            db.clear_game(self.conn, *key)
            await self.notice(interaction, "That game is over. Send /play for another.")
        elif err.status in (400, 429) and err.message:
            await self.notice(interaction, err.message)
        else:
            log.warning("api error %s %s: %s", err.status, err.code, err.message)
            await self.notice(interaction, "The game server did not answer. Try again in a moment.")

    async def run_locked(self, key: Key, interaction: discord.Interaction, action) -> None:
        async with self.locks[key]:
            try:
                await action()
            except ApiError as err:
                await self.api_failed(key, interaction, err)
            except discord.HTTPException as err:
                log.warning("discord refused a reply in %s: %r", key[0], err)

    # A game.

    async def start_game(self, key: Key, interaction: discord.Interaction) -> None:
        user_id = key[1]
        run = await self.api.new_run(user_id)
        q = await self.api.new_question(user_id, run["run_id"])
        old = db.get_game(self.conn, *key)
        if old:
            await self.retire_card(key[0], old["msg_id"])
        embed, rows = views.question_card(q, self.button, user_id, run["run_id"])
        msg = await interaction.followup.send(embed=embed, view=make_view(rows), wait=True)
        db.set_game(self.conn, key[0], user_id, run["run_id"], msg.id, {"question": q})

    async def answer(self, key: Key, interaction, game, payload: dict) -> None:
        state = db.state_of(game)
        q = state.get("question")
        if not q or q["question_id"] != payload["question_id"] or "result" in state:
            await self.notice(interaction, "That question has been answered.")
            return
        result = await self.api.answer(key[1], q["question_id"], payload["index"])
        await self.edit_card(interaction, views.answered_card(q, result, self.button, key[1], game["run_id"]))
        db.set_state(self.conn, *key, {"question": q, "result": result})

    async def next_question(self, key: Key, interaction, game) -> None:
        q = await self.api.new_question(key[1], game["run_id"])
        await self.edit_card(interaction, views.question_card(q, self.button, key[1], game["run_id"]))
        db.set_state(self.conn, *key, {"question": q})

    async def results(self, key: Key, interaction, game) -> None:
        result = db.state_of(game).get("result")
        if not result or not result["finished"]:
            return
        name = self.display_names.get(key[1])
        await self.edit_card(interaction, views.results_card(result, self.button, key[1], game["run_id"], name))

    async def submit_name(self, key: Key, interaction, game, name: str) -> None:
        """Adds the finished game under a name, from the card's button or its
        name box; either way the card is redrawn in place."""
        try:
            submitted = await self.api.submit(game["run_id"], name)
        except ApiError as err:
            if err.status == 400:
                await self.notice(interaction, f"{err.message or 'That name will not work.'} Press Another name to try again.")
                return
            raise
        result = db.state_of(game).get("result")
        await self.edit_card(interaction, views.submitted_card(result, submitted, self.button, key[1]))
        db.set_state(self.conn, *key, {"result": result, "submitted": submitted})

    async def leaderboard(self, user_id: int, interaction: discord.Interaction) -> None:
        data = await self.api.leaderboard()
        embed, rows = views.leaderboard_card(data.get("entries", []), self.button, user_id)
        await interaction.followup.send(embed=embed, view=make_view(rows))

    # Entry points.

    async def cmd_help(self, interaction: discord.Interaction) -> None:
        self.remember(interaction.user)
        embed, rows = views.help_card(self.button, interaction.user.id, self.config.site_url, self.config.donation_url)
        # Only the asker needs the rules in a server channel.
        await interaction.response.send_message(embed=embed, view=make_view(rows), ephemeral=interaction.guild_id is not None)

    async def cmd_play(self, interaction: discord.Interaction) -> None:
        self.remember(interaction.user)
        await interaction.response.defer(thinking=True)
        key = self.key_of(interaction)
        await self.run_locked(key, interaction, lambda: self.start_game(key, interaction))

    async def cmd_leaderboard(self, interaction: discord.Interaction) -> None:
        self.remember(interaction.user)
        await interaction.response.defer(thinking=True)
        key = self.key_of(interaction)
        await self.run_locked(key, interaction, lambda: self.leaderboard(interaction.user.id, interaction))

    async def on_name_modal(self, interaction: discord.Interaction, run_id: str, name: str) -> None:
        self.remember(interaction.user)
        key = self.key_of(interaction)
        await interaction.response.defer()

        async def act():
            game = db.get_game(self.conn, *key)
            if game is None or game["run_id"] != run_id:
                await self.notice(interaction, "That game is over. Send /play for another.")
                return
            await self.submit_name(key, interaction, game, name.strip())

        await self.run_locked(key, interaction, act)

    async def on_button(self, interaction: discord.Interaction, button_id: str) -> None:
        record = db.read_button(self.conn, button_id)
        if record is None:
            await self.notice(interaction, "That button has expired. Send /play to start again.")
            return
        kind, payload = record
        if payload.get("user_id") not in (None, interaction.user.id):
            await self.notice(interaction, "That button belongs to someone else.")
            return
        self.remember(interaction.user)
        key = self.key_of(interaction)

        if kind == "play":
            await interaction.response.defer(thinking=True)
            await self.run_locked(key, interaction, lambda: self.start_game(key, interaction))
            return
        if kind == "leaderboard":
            await interaction.response.defer(thinking=True)
            await self.run_locked(key, interaction, lambda: self.leaderboard(interaction.user.id, interaction))
            return

        game = db.get_game(self.conn, *key)
        if game is None or game["run_id"] != payload.get("run_id"):
            await self.notice(interaction, "That game is over. Send /play for another.")
            return
        # The name box has to be the interaction's first answer, before any defer.
        if kind == "submit" and not payload.get("name"):
            await interaction.response.send_modal(NameModal(self, game["run_id"]))
            return

        await interaction.response.defer()

        async def act():
            fresh = db.get_game(self.conn, *key)
            if fresh is None or fresh["run_id"] != payload.get("run_id"):
                await self.notice(interaction, "That game is over. Send /play for another.")
                return
            if kind == "answer":
                await self.answer(key, interaction, fresh, payload)
            elif kind == "next":
                await self.next_question(key, interaction, fresh)
            elif kind == "results":
                await self.results(key, interaction, fresh)
            elif kind == "submit":
                await self.submit_name(key, interaction, fresh, payload["name"])

        await self.run_locked(key, interaction, act)

    # The timeout. A run cannot be answered or submitted after an hour, so its
    # card is left with only a Play again button then.

    async def expire(self, game) -> None:
        key = (game["channel_id"], game["user_id"])
        async with self.locks[key]:
            current = db.get_game(self.conn, *key)
            if current is None or current["run_id"] != game["run_id"]:
                return
            db.clear_game(self.conn, *key)
            if "submitted" in db.state_of(current):
                return
            await self.retire_card(
                key[0], current["msg_id"], [[self.button("play", "Timed out. Play again", views.GREY, user_id=key[1])]]
            )

    async def run_scheduler(self, stopping: asyncio.Event) -> None:
        last_prune = time.time()
        while not stopping.is_set():
            for game in db.expired_games(self.conn, time.time()):
                try:
                    await self.expire(game)
                except Exception:  # noqa: BLE001 - one card must not stop the rest
                    log.exception("expiry failed for %s", game["channel_id"])
            if time.time() - last_prune > 3600:
                db.prune(self.conn)
                last_prune = time.time()
            try:
                await asyncio.wait_for(stopping.wait(), timeout=TICK_S)
            except asyncio.TimeoutError:
                pass
