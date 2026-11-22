# Phase 8 — Telegram Mini App — Plan

Date: 2026-11-21. Requested by Goodnews ("proceed to the next phase")
after the Auto Trading Agent went live.

## What a Mini App is

A web app that opens INSIDE Telegram (a button in the bot opens a full
screen web view). Same Zeus, bigger screen: charts, lists and buttons
instead of only chat messages. It talks to the bot's backend over HTTPS
and proves who the user is with Telegram's own signed data (initData),
so only the owner can use it.

## Screens (same Zeus, bigger screen)

- Portfolio — balances, positions with live prices, PnL cards.
- Scanner — New Pairs / Trending with the user's chain, timeframe,
  source and thresholds; tap a token for the full 10-layer preview.
- Buy / Sell — the same confirm screens as the chat bot, same
  idempotency, Paper first.
- 🤖 Auto Trading — status, Activate toggle, settings, Activity Log.
- 🔴 Live Trading (devnet) — wallet, Buy devUSDC, positions, history,
  kill switch. Same owner-only gate, same LIVE banner.
- Research — favorites, ATH board, alerts, wallet portfolio view.
- Settings — Trading Settings, Scanner Settings, risk settings.

Everything the chat bot does, the Mini App does through the same
services — one set of rules, two ways to see them. Paper first, live
devnet gated exactly as now, mainnet off.

## Tech shape

- Frontend: a small web app (same Trojan/Maestro/Photon card style).
  No separate design system — it reuses the bot's formatting.
- Backend: a small HTTPS API added to the bot process
  (`src/miniapp/`), owner-only, auth on every call.
- Auth (corrected 2026-11-21): Telegram initData validation ALONE
  does not work in this deployment — the bot holds a credential
  surrogate, not the real BotFather token, and Telegram signs
  initData with the real token. So auth is a bot-minted login code:
  /miniapp (or the app's Log in button via WebApp.sendData) mints a
  single-use 10-minute code, the app exchanges it once for a 24h
  session token (migration 013, hashes only, never the codes), and
  the server checks the session on every call, owner id on top.
  initData validation stays in the code as the auth path for
  deployments that hold the real token.
- The bot keeps working in chat exactly as now — the Mini App is an
  extra front door, not a replacement.

## The one decision: where it lives (hosting)

A Mini App needs a PUBLIC HTTPS address that Telegram's servers can
reach. The bot currently runs in the Muse workspace VM, which is not
publicly reachable — that is also what Phase 9 (Production
Deployment) is about. So Phase 8 has two honest options:

1. **Build the Mini App UI + API now, launch it with hosting.**
   Build everything, test the UI in a preview, and switch it on when
   the bot moves to a public server (Phase 9). No wasted work — the
   code is the same either way.
2. **Host the Mini App on Muse (fullstack space) and keep the bot
   where it is.** The UI would live on a public Muse link, but its
   backend would still need a live line to the bot's database and
   engines in this VM — that line does not exist today, so this route
   needs a small public API bridge first.

Recommendation: option 1 — build the app now, and decide the server
together (a small cloud server; cost and account are the user's call).
The Mini App and the production move are the same job, done once.

## Verification

- Every Mini App action goes through the same tested engines
  (paper buy/sell, live devnet, agent) — no duplicate trading logic.
- Auth tests: bad/expired initData is rejected; non-owner is denied.
- UI checks: every screen renders with real data in a preview.
- Launch check in Telegram: open the Mini App from the bot, see the
  live portfolio, place a Paper buy, watch the Activity Log.

## Status — BUILT AND PROVEN LOCALLY 2026-11-21 ~23:05 EST

- 318 tests pass (304 + 14 new Mini App tests).
- Built: `src/miniapp/` — auth.ts (initData validation), sessions.ts
  (login codes + session tokens, migration 013), api.ts (14 endpoints
  over the real engines), server.ts (localhost HTTP, static UI +
  /api), web/ (index.html, app.js, style.css — Portfolio, Scanner +
  token preview + paper buy/sell, Agent, Live devnet, More).
- Bot: /miniapp command (12th persistent command) mints a login
  code and sends the app link; web_app_data handler answers the
  app's Log in button with a fresh link. Menu button registers only
  when MINIAPP_URL is set.
- Live proof (scripts/miniapp-proof.mjs, 14/14 PASS): health, 401
  without auth, code exchange, replay 401, bad session 401, other
  user 403, status/portfolio/token/agent over a real session, a
  0.01 SOL wSOL paper buy + 100% sell round trip (realised PnL
  -$0.009 simulated fees), app shell serves. Bot pid 17909, Mini
  App server on 127.0.0.1:8787, agent still ON (Unlimited, min 90).
- NOT yet openable inside Telegram: the server is localhost-only.
  The public launch waits on hosting (Phase 9). /miniapp in chat
  says this plainly until then.
- Auth correction (found while building): initData validation alone
  cannot work here — the bot holds a credential surrogate, not the
  real token. The login-code + session flow is the auth; initData
  stays as the path for real-token deployments.

## After this

- Phase 9 Production Deployment: move the bot (and the Mini App) to
  its permanent public home, with the watchdog replaced by real
  process supervision.
