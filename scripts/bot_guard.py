#!/usr/bin/env python3
"""Single-instance guard for the Zeus Terminal bot.

find_bot_pids() lists the PIDs of running `node dist/index.js` processes
(the bot). run-bot.py refuses to start a second one; the heartbeat
watchdog only restarts when none is running.

The pattern is anchored (^...$) on purpose: an unanchored substring
match would also catch any shell whose own command line merely mentions
"node dist/index.js" (for example a grep for it), and the guard would
refuse to start a bot that is not actually running.

Exit codes when run as a script: 0 = at most one instance, 2 = duplicates.
"""
import subprocess
import sys

BOT_PATTERN = r"^node dist/index\.js$"


def find_bot_pids(pattern: str = BOT_PATTERN) -> list[int]:
    try:
        out = subprocess.run(
            ["pgrep", "-f", pattern], capture_output=True, text=True, timeout=10
        )
    except (FileNotFoundError, subprocess.SubprocessError):
        return []
    pids = []
    for line in out.stdout.splitlines():
        line = line.strip()
        if line.isdigit():
            pids.append(int(line))
    return pids


if __name__ == "__main__":
    pids = find_bot_pids()
    print(" ".join(str(p) for p in pids))
    sys.exit(0 if len(pids) <= 1 else 2)
