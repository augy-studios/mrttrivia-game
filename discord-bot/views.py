"""Message builders. Each returns (embed, rows): an embed and rows of buttons.
`button(kind, label, style, **payload)` is passed in, so the registry stays in
one place. The wording follows telegram-bot/views.py.

A game is one card, redrawn at each step: the question, the answer with its
fact, then the final score.
"""

from __future__ import annotations

import unicodedata

import discord

from commands import COMMANDS

# The PWA's default brand mint, and its light mode ok and error colours.
BRAND = discord.Colour(0xCCFFCC)
RIGHT = discord.Colour(0x0F7234)
WRONG = discord.Colour(0xB91C1C)

NAME_LENGTH = 20

GREY = discord.ButtonStyle.secondary
PRIMARY = discord.ButtonStyle.primary
SUCCESS = discord.ButtonStyle.success

LETTERS = "ABCD"


def clean_name(value: str | None) -> str | None:
    """A Discord display name made fit for the leaderboard, following
    main-site/api/_lib/names.js: emoji and other symbols dropped, whitespace
    collapsed, cut to 20 characters. None when nothing usable is left. The
    API still has the last word, profanity included."""
    name = unicodedata.normalize("NFKC", value or "")
    name = "".join(c for c in name if c in " _-" or c.isspace() or unicodedata.category(c)[0] in "LNM")
    name = " ".join(name.split())[:NAME_LENGTH].strip()
    return name if any(unicodedata.category(c)[0] in "LN" for c in name) else None


def escape(text) -> str:
    return discord.utils.escape_markdown(str(text))


def score_footer(score: int, correct: int, answered: int) -> str:
    if answered == 0:
        return "Tap an answer. The quicker you are, the more it is worth."
    return f"{score} points, {correct} of {answered} right"


def question_card(q: dict, button, user_id: int, run_id: str):
    embed = discord.Embed(
        title=f"Question {q['index']} of {q['total']}",
        description=f"**{escape(q['prompt'])}**",
        colour=BRAND,
    )
    embed.set_footer(text=score_footer(q["run_score"], q["run_correct"], q["index"] - 1))
    # Discord caps a button label at 80 characters; names are far shorter.
    rows = [
        [button("answer", option[:80], GREY, run_id=run_id, question_id=q["question_id"], index=i, user_id=user_id)]
        for i, option in enumerate(q["options"])
    ]
    return embed, rows


def answered_card(q: dict, result: dict, button, user_id: int, run_id: str):
    right = q["options"][result["answer_index"]]
    lines = [f"**{escape(q['prompt'])}**", ""]
    for i, option in enumerate(q["options"]):
        if i == result["answer_index"]:
            lines.append(f"{LETTERS[i]}. **{escape(option)}**, the answer")
        elif i == result["chosen_index"]:
            lines.append(f"{LETTERS[i]}. ~~{escape(option)}~~, your answer")
        else:
            lines.append(f"{LETTERS[i]}. {escape(option)}")
    lines.append("")
    if result["correct"]:
        lines.append(f"Right: **{escape(right)}**, +{result['points']} points.")
    else:
        lines.append(f"Not quite. The answer is **{escape(right)}**.")
    lines.append(f"*{escape(result['fact'])}*")

    embed = discord.Embed(
        title=f"Question {result['index']} of {result['total']}",
        description="\n".join(lines),
        colour=RIGHT if result["correct"] else WRONG,
    )
    embed.set_footer(text=score_footer(result["run_score"], result["run_correct"], result["index"]))
    if result["finished"]:
        nxt = button("results", "See your score", PRIMARY, run_id=run_id, user_id=user_id)
    else:
        nxt = button("next", "Next question", PRIMARY, run_id=run_id, user_id=user_id)
    return embed, [[nxt]]


def final_embed(result: dict, extra: str) -> discord.Embed:
    return discord.Embed(
        title="Game over",
        description=f"**{result['run_score']}** points, {result['run_correct']} of {result['total']} right.\n\n{extra}",
        colour=BRAND,
    )


def results_card(result: dict, button, user_id: int, run_id: str, name: str | None, note: str | None = None):
    """Adding to the leaderboard in one tap under the Discord display name,
    or under another name typed into a box."""
    extra = "Add this game to the leaderboard? Names are shared: anyone who picks the same one shares its entry."
    if note:
        extra += f"\n\n*{escape(note)}*"
    play = button("play", "Play again", GREY, user_id=user_id)
    board = button("leaderboard", "Leaderboard", GREY, user_id=user_id)
    if name:
        add = [
            button("submit", f"Add as {name}", SUCCESS, run_id=run_id, user_id=user_id, name=name),
            button("submit", "Another name", GREY, run_id=run_id, user_id=user_id),
        ]
    else:
        add = [button("submit", "Add to leaderboard", SUCCESS, run_id=run_id, user_id=user_id)]
    return final_embed(result, extra), [add, [play, board]]


def submitted_card(result: dict, submitted: dict, button, user_id: int):
    extra = (
        f"Added as **{escape(submitted['name'])}**. Best score **{submitted['best_score']}**, "
        f"ranked **{submitted['rank']}**."
    )
    return final_embed(result, extra), [
        [button("play", "Play again", GREY, user_id=user_id), button("leaderboard", "Leaderboard", GREY, user_id=user_id)]
    ]


def leaderboard_card(entries: list[dict], button, user_id: int, limit: int = 10):
    if entries:
        width = max(len(str(e["score"])) for e in entries[:limit])
        rows = [f"`{e['rank']:>2}` `{e['score']:>{width}}` {escape(e['name'])}" for e in entries[:limit]]
        text = "\n".join(rows) + "\n\nEach name's best game. Anyone who picks the same name shares its entry."
    else:
        text = "No scores yet. Finish a game and add yours."
    embed = discord.Embed(title="Leaderboard", description=text, colour=BRAND)
    return embed, [[button("play", "Play", PRIMARY, user_id=user_id)]]


def help_card(button, user_id: int, site_url: str, donation_url: str | None):
    """Everything a start command would say. There is no start command."""
    embed = discord.Embed(
        title="Singapore MRT trivia",
        description=(
            "Ten questions about MRT and LRT stations: what they used to be called, when they opened, "
            "which line came first. Four answers each, one tap. No sign up."
        ),
        colour=BRAND,
    )
    embed.add_field(
        name="How to play",
        value=(
            "1. Send /play, or press Play below.\n"
            "2. Tap an answer. The card shows whether it was right, and a fact about the answer.\n"
            "3. Press Next question. After the tenth, see your score and add it to the leaderboard."
        ),
        inline=False,
    )
    embed.add_field(
        name="Scoring",
        value=(
            "A right answer is 100 points, plus up to 50 for speed: all 50 within 5 seconds, less the longer "
            "you take, none after 20. A wrong answer is 0. A perfect game is 1500."
        ),
        inline=False,
    )
    embed.add_field(
        name="Leaderboard",
        value=(
            "Add a finished game in one tap under your Discord display name, or pick another name of up to "
            "20 characters, within an hour of starting it. The board shows each name's best game. Names are "
            "not accounts: anyone who picks the same name shares its entry."
        ),
        inline=False,
    )
    embed.add_field(
        name="Commands",
        value="\n".join(f"`/{name}` {escape(description)}" for name, description in COMMANDS),
        inline=False,
    )
    embed.add_field(
        name="About",
        value=(
            "There is no account. Games are kept against your Discord user id so the game can find them again, "
            "and games that never reach the leaderboard are deleted after two days. Only a name you choose to "
            "submit is ever shown. Facts come from Wikidata and Wikipedia, and the station list from the "
            "sgraildata project. The same game runs in the browser, with the same leaderboard."
        ),
        inline=False,
    )
    links = [discord.ui.Button(label="Play in the browser", url=site_url)]
    if donation_url:
        links.append(discord.ui.Button(label="Buy Augy a Coffee", url=donation_url))
    rows = [[button("play", "Play", PRIMARY, user_id=user_id), button("leaderboard", "Leaderboard", GREY, user_id=user_id)], links]
    return embed, rows
