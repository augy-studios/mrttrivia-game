"""The slash commands, as `/help` lists them. bot.py registers each one with
this description, and syncs the list with Discord at every startup.

No `start` command: `help` is the start. Descriptions never name the bot, and
Discord caps each at 100 characters.
"""

COMMANDS = [
    ("help", "How to play, scoring, the leaderboard, and every command."),
    ("play", "Start a new game of ten questions."),
    ("leaderboard", "The best score for each name."),
]

DESCRIPTIONS = dict(COMMANDS)


if __name__ == "__main__":
    for name, description in COMMANDS:
        print(f"/{name} - {description}")
