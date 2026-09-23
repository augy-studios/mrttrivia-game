"""Message builders. Each returns (rich, buttons). `button(kind, label,
**payload)` is passed in, so the registry stays in one place.

A game is one card, redrawn at each step: the question, the answer with its
fact, then the final score.
"""

from __future__ import annotations

import unicodedata

from telethon import Button

import reply as r
from commands import COMMANDS

NAME_LENGTH = 20


def clean_name(value: str | None) -> str | None:
    """A Telegram first name made fit for the leaderboard, following
    main-site/api/_lib/names.js: emoji and other symbols dropped, whitespace
    collapsed, cut to 20 characters. None when nothing usable is left. The
    API still has the last word, profanity included."""
    name = unicodedata.normalize("NFKC", value or "")
    name = "".join(c for c in name if c in " _-" or c.isspace() or unicodedata.category(c)[0] in "LNM")
    name = " ".join(name.split())[:NAME_LENGTH].strip()
    return name if any(unicodedata.category(c)[0] in "LN" for c in name) else None


def score_line(score: int, correct: int, answered: int) -> dict:
    if answered == 0:
        return r.text("Tap an answer. The quicker you are, the more it is worth.")
    return r.para(
        f"**{score}** points, {correct} of {answered} right",
        f"{score} points, {correct} of {answered} right",
    )


def question_card(q: dict, button, user_id: int, run_id: str):
    rich = r.join(
        [
            r.heading(f"Question {q['index']} of {q['total']}", 2),
            r.para(f"**{r.escape_md(q['prompt'])}**", q["prompt"]),
            score_line(q["run_score"], q["run_correct"], q["index"] - 1),
        ]
    )
    # One option per row: station and line names are too long to pair up.
    buttons = [
        [button("answer", option, run_id=run_id, question_id=q["question_id"], index=i, user_id=user_id)]
        for i, option in enumerate(q["options"])
    ]
    return rich, buttons


def verdict(q: dict, result: dict) -> dict:
    right = q["options"][result["answer_index"]]
    if result["correct"]:
        return r.para(f"Right: **{r.escape_md(right)}**, +{result['points']} points.", f"Right: {right}, +{result['points']} points.")
    picked = q["options"][result["chosen_index"]]
    return r.para(
        f"Not {r.escape_md(picked)}. The answer is **{r.escape_md(right)}**.",
        f"Not {picked}. The answer is {right}.",
    )


def answered_card(q: dict, result: dict, button, user_id: int, run_id: str):
    rich = r.join(
        [
            r.heading(f"Question {result['index']} of {result['total']}", 2),
            r.para(f"**{r.escape_md(q['prompt'])}**", q["prompt"]),
            verdict(q, result),
            r.para(f"*{r.escape_md(result['fact'])}*", result["fact"]),
            score_line(result["run_score"], result["run_correct"], result["index"]),
        ]
    )
    if result["finished"]:
        nxt = button("results", "See your score", run_id=run_id, user_id=user_id)
    else:
        nxt = button("next", "Next question", run_id=run_id, user_id=user_id)
    return rich, [[nxt]]


def final_lines(result: dict) -> list[dict]:
    return [
        r.heading("Game over"),
        r.para(
            f"**{result['run_score']}** points, {result['run_correct']} of {result['total']} right.",
            f"{result['run_score']} points, {result['run_correct']} of {result['total']} right.",
        ),
    ]


def results_card(result: dict, button, user_id: int, run_id: str, name: str | None, note: str | None = None):
    """Adding to the leaderboard in one tap under the saved name (the
    Telegram first name until one is picked), or under another name typed
    next."""
    rich = r.join(
        [
            *final_lines(result),
            r.text("Add this game to the leaderboard? Names are shared: anyone who picks the same one shares its entry."),
            r.para(f"*{r.escape_md(note)}*", note) if note else None,
        ]
    )
    play = button("play", "Play again", user_id=user_id)
    board = button("leaderboard", "Leaderboard", user_id=user_id)
    if name:
        add = [
            button("submit", f"Add as {name}", run_id=run_id, user_id=user_id, name=name),
            button("submit", "Another name", run_id=run_id, user_id=user_id),
        ]
    else:
        add = [button("submit", "Add to leaderboard", run_id=run_id, user_id=user_id)]
    return rich, [add, [play, board]]


def submitted_line(submitted: dict) -> dict:
    """Where the name now stands on both boards."""
    name = submitted["name"]
    games = submitted.get("games") or 1
    plural = "game" if games == 1 else "games"
    md = [
        f"Added as **{r.escape_md(name)}**.",
        f"Best score **{submitted['best_score']}**, ranked **{submitted['rank']}**.",
    ]
    plain = [f"Added as {name}.", f"Best score {submitted['best_score']}, ranked {submitted['rank']}."]
    if submitted.get("total") is not None:
        md.append(f"Total **{submitted['total']}** over {games} {plural}, ranked **{submitted['total_rank']}**.")
        plain.append(f"Total {submitted['total']} over {games} {plural}, ranked {submitted['total_rank']}.")
    return r.para(" ".join(md), " ".join(plain))


def submitted_card(result: dict, submitted: dict, button, user_id: int):
    rich = r.join([*final_lines(result), submitted_line(submitted)])
    return rich, [[button("play", "Play again", user_id=user_id), button("leaderboard", "Leaderboard", user_id=user_id)]]


ON_OFF = {True: "On", False: "Off"}


def settings_card(settings: dict, button, user_id: int, note: str | None = None):
    name = settings["name"]
    default = settings.get("name_is_default", False)
    shown = f"{name} (your Telegram name)" if name and default else name or "Not set"
    rich = r.join(
        [
            r.para(f"*{r.escape_md(note)}*", note) if note else None,
            r.heading("Settings"),
            r.table(
                ["Setting", "Now"],
                [
                    ["Leaderboard name", shown],
                    ["Add finished games automatically", ON_OFF[settings["auto_submit"]]],
                    ["Remove old game cards", ON_OFF[settings["tidy_chat"]]],
                ],
            ),
            r.text(
                "Until you pick a leaderboard name, your Telegram first name is used. A name you set here or "
                "type when adding a game is remembered instead; clear it to go back to your Telegram name. "
                "With automatic adding on, every finished game goes on the leaderboard under it."
            ),
        ]
    )

    def toggle(key: str, label: str):
        return [button("setting", f"{label}: {ON_OFF[settings[key]]}", key=key, user_id=user_id)]

    name_row = [button("setname", "Change name" if name else "Set name", user_id=user_id)]
    if name and not default:
        name_row.append(button("setting", "Use Telegram name", key="name", user_id=user_id))
    buttons = [
        name_row,
        toggle("auto_submit", "Add automatically"),
        toggle("tidy_chat", "Remove old cards"),
    ]
    return rich, buttons


def leaderboard_card(board: str, entries: list[dict], button, user_id: int, limit: int = 10):
    """Either board, with a button that swaps to the other in place."""
    if board == "total":
        parts = [r.heading("Leaderboard: total points")]
        table = r.table(
            ["#", "Name", "Total", "Games"],
            [[e["rank"], e["name"], e["total"], e["games"]] for e in entries[:limit]],
        )
        about = "Every game added to the leaderboard under a name, scores added up."
        switch = button("leaderboard", "Best scores", board="best", user_id=user_id)
    else:
        parts = [r.heading("Leaderboard: best score")]
        table = r.table(["#", "Name", "Score"], [[e["rank"], e["name"], e["score"]] for e in entries[:limit]])
        about = "Each name's single best game."
        switch = button("leaderboard", "Total points", board="total", user_id=user_id)

    if entries:
        parts.append(table)
        parts.append(r.text(f"{about} Anyone who picks the same name shares its entry."))
    else:
        parts.append(r.text("No scores yet. Finish a game and add yours."))
    return r.join(parts), [[switch, button("play", "Play", user_id=user_id)]]


def start_card(button, user_id: int, site_url: str, donation_url: str | None):
    """Everything a help command would say. There is no help command."""
    rich = r.join(
        [
            r.heading("Singapore MRT trivia"),
            r.text(
                "Ten questions about MRT and LRT stations: what they used to be called, when they opened, "
                "which line came first. Four answers each, one tap. No sign up."
            ),
            r.heading("How to play", 2),
            r.numbered(
                [
                    r.text("Send /play, or press Play below."),
                    r.text("Tap an answer. The card shows whether it was right, and a fact about the answer."),
                    r.text("Press Next question. After the tenth, see your score and add it to the leaderboard."),
                ]
            ),
            r.heading("Scoring", 2),
            r.table(
                ["What happens", "Points"],
                [
                    ["A right answer", "100"],
                    ["Answered within 5 seconds", "+50"],
                    ["Answered within 20 seconds", "+1 to +49, less the longer you take"],
                    ["A wrong answer", "0"],
                ],
            ),
            r.text("The clock starts when the question appears. A perfect game is 1500."),
            r.heading("Leaderboard", 2),
            r.text(
                "Add a finished game in one tap under your Telegram first name, or pick another name of up to "
                "20 characters, within an hour of starting it. There are two boards: best score, each name's "
                "single best game, and total points, every game under a name added up. Names are not accounts: "
                "anyone who picks the same name shares its entry."
            ),
            r.text(
                "A name you pick is remembered in place of your Telegram name. Change it, or have every "
                "finished game added automatically, in /settings."
            ),
            r.heading("Settings", 2),
            r.text(
                "/settings holds your leaderboard name, automatic adding, and whether old game cards are "
                "removed to keep the chat tidy."
            ),
            r.heading("Commands", 2),
            r.table(["Command", "What it does"], [[f"/{name}", description] for name, description in COMMANDS]),
            r.heading("About", 2),
            r.text(
                "There is no account. Games are kept against your Telegram user id so the game can find them "
                "again, and games that never reach the leaderboard are deleted after two days. Your settings, "
                "including your leaderboard name, are kept by the bot against the same id. Only a name you "
                "choose to submit is ever shown. Works in private chats only."
            ),
            r.text(
                "Facts come from Wikidata, Wikipedia and Land Transport Guru, and the station list from the "
                "sgraildata project. The same game runs in the browser, with the same leaderboard."
            ),
        ]
    )
    buttons = [
        [button("play", "Play", user_id=user_id), button("leaderboard", "Leaderboard", user_id=user_id)],
        [Button.url("Play in the browser", site_url)],
    ]
    if donation_url:
        buttons.append([Button.url("Buy Augy a Coffee", donation_url)])
    return rich, buttons
