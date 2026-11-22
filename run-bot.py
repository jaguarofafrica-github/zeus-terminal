#!/usr/bin/env python3
"""Start Zeus Terminal bot using the stored Telegram credential surrogate.

Gets the hsurr: surrogate from authd and passes it as TELEGRAM_BOT_TOKEN
to node dist/index.js. The surrogate is never printed, logged, or written
to a file. The egress proxy swaps it for the real BotFather token on
requests to api.telegram.org.
"""
import os
import sys

sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import dynamic_credential_entry

# Single-instance guard: never start a second bot while one is polling.
# Two instances competing for getUpdates cause Telegram 429s and stale
# "query is too old" callback errors. The heartbeat watchdog only runs
# this script when the bot is down, so the guard does not block restarts.
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "scripts"))
from bot_guard import find_bot_pids

already = find_bot_pids()
if already:
    print(f"Zeus bot is already running (pid {already[0]}). Not starting another one.")
    sys.exit(1)

entry = dynamic_credential_entry("custom.telegram-bot-api")
surrogate = str(entry["surrogate"]).strip()
os.environ["TELEGRAM_BOT_TOKEN"] = surrogate
# Never print the token or surrogate.
os.chdir(os.path.expanduser("~/workspace/wagmi"))
os.execvpe("node", ["node", "dist/index.js"], os.environ)
