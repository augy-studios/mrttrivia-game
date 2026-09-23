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
    """Adding to the leaderboard in one tap under the Telegram first name, or
    under another name typed next."""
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


def submitted_card(result: dict, submitted: dict, button, user_id: int):
    rich = r.join(
        [
            *final_lines(result),
            r.para(
                f"Added as **{r.escape_md(submitted['name'])}**. Best score **{submitted['best_score']}**, "
                f"ranked **{submitted['rank']}**.",
                f"Added as {submitted['name']}. Best score {submitted['best_score']}, ranked {submitted['rank']}.",
            ),
        ]
    )
    return rich, [[button("play", "Play again", user_id=user_id), button("leaderboard", "Leaderboard", user_id=user_id)]]


def leaderboard_card(entries: list[dict], button, user_id: int, limit: int = 10):
    parts = [r.heading("Leaderboard")]
    if entries:
        parts.append(r.table(["#", "Name", "Score"], [[e["rank"], e["name"], e["score"]] for e in entries[:limit]]))
        parts.append(r.text("Each name's best game. Anyone who picks the same name shares its entry."))
    else:
        parts.append(r.text("No scores yet. Finish a game and add yours."))
    return r.join(parts), [[button("play", "Play", user_id=user_id)]]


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
                "20 characters, within an hour of starting it. The board shows each name's best game. Names are "
                "not accounts: anyone who picks the same name shares its entry."
            ),
            r.heading("Commands", 2),
            r.table(["Command", "What it does"], [[f"/{name}", description] for name, description in COMMANDS]),
            r.heading("About", 2),
            r.text(
                "There is no account. Games are kept against your Telegram user id so the game can find them "
                "again, and games that never reach the leaderboard are deleted after two days. Only a name you "
                "choose to submit is ever shown. Works in private chats only."
            ),
            r.text(
                "Facts come from Wikidata and Wikipedia, and the station list from the sgraildata project. The "
                "same game runs in the browser, with the same leaderboard."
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
