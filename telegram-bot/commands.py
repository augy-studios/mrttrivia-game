"""The command list. `start` prints it, the bot registers it with Telegram at
every startup, and `python commands.py` prints the block for BotFather.

No `help` command: `start` is the help. Descriptions never name the bot.
"""

COMMANDS = [
    ("start", "How to play, scoring, the leaderboard, and every command."),
    ("play", "Start a new game of ten questions."),
    ("leaderboard", "Best scores and total points, one row per name."),
    ("settings", "Your leaderboard name, automatic adding and chat tidying."),
]


def botfather_lines() -> list[str]:
    return [f"{name} - {description}" for name, description in COMMANDS]


if __name__ == "__main__":
    print("\n".join(botfather_lines()))
