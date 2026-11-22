# Phase 5 — Wallet Tracking: plan (draft, 2026-11-21)

Prepared after Phase 4 went live (81/81 tests, bot restarted 16:50 UTC).
**Provider decided 2026-11-21 16:41 EST: stay on public RPC (option A).**
**BUILT 2026-11-21: user said "Continue with the phases" — go-ahead given.
119 tests passing (100 baseline + 19 new wallet tests). Bot restart pending
with the main agent.**

## What Phase 5 is (from the master prompt, §9)

Track selected Solana wallets — add / remove / label them, view them, see
their buys and sells, review token activity and transaction history, get
activity notifications, and analyse wallet behaviour where reliable data
permits. **Tracking only. It must not automatically execute trades.**
Copy trading is a separate future feature with its own permission and risk
controls — explicitly out of scope here.

This is the Grok Bot "Scout" idea from the user's video, but as a service:
watch wallets, report what they did, never copy them.

## Where we start

- `src/telegram/bot.ts` — `menu:wallets` is still a placeholder toast:
  "Wallet Tracker comes in Phase 5 — tracking only, no auto-trading."
  The 👛 Wallet Tracker button already exists on the main menu
  (`src/telegram/mainMenu.ts`).
- No wallet tables, no wallet service, no signature polling anywhere in
  `src/`. `grep` for `getSignaturesForAddress` returns nothing.
- Current RPC is the public endpoint `https://api.mainnet-beta.solana.com`
  (`.env.example`, `SOLANA_RPC_URL`). The existing `SolanaRpcProvider`
  (`src/providers/rpc.ts`) only does mint info — no transaction history.
- DB pattern to follow: migrations in `src/db/migrations/`
  (001 users/balances/positions/trades, 003 scan_history + scanner_settings,
  004 developer_mode). Phase 5 adds migration 005.

## Proposed scope (v1, paper-safe)

1. **Manage wallets** — add by Solana address (validated, no private keys
   ever), label/name, list, remove. Per-user, owner-only to start (Goodnews,
   Telegram id 7092747764). Suggested cap to start: 10 tracked wallets.
2. **Activity view** — per wallet: recent buys/sells with token, amount,
   time, signature link; token activity summary. Show UNKNOWN when a
   transaction can't be decoded — never invent a buy/sell.
3. **Notifications** — Telegram alert when a tracked wallet buys/sells a
   token (on by default, toggle per wallet). No auto-trade follows.
4. **Wallet analytics (light)** — win-rate / activity counts only where the
   data actually supports them; label anything estimated as estimated.
   Do not present a "smart wallet" verdict from thin data.
5. **Telegram UI** — same Trojan/Maestro/Photon card style as Phase 4,
   with ⬅️ Back / 🏠 Main Menu on every screen (already the convention in
   `src/telegram/mainMenu.ts`).

Out of scope: copy trading, alerts that trigger buys, live trading,
multi-user wallet sharing.

## The one decision that changes the build: provider

Public RPC polling (`getSignaturesForAddress` per wallet, on a timer) is
the $0 starting point, but Solana's own docs say the public endpoints are
rate-limited, have no SLA and are unsuitable for production flows, and
`getSignaturesForAddress` is an expensive, high-weight call. Polling many
wallets on a tight timer will hit that ceiling fast.

Options, checked 2026-11-21:

| Option | Cost | Notes |
|---|---|---|
| A. Public RPC polling (current `SOLANA_RPC_URL`) | $0 | Simplest, no new key. Slow / rate-limited; fine for 1–3 wallets polled every few minutes, not for real-time or many wallets. |
| B. Helius free tier as RPC + `getSignaturesForAddress` / enhanced history | $0, 1M credits/mo, 10 req/s RPC, 2 req/s Enhanced APIs; `getSignaturesForAddress` costs 10 credits/call | Needs a free Helius API key from the user. Far more headroom than public RPC; still needs polling + a last-seen-signature cursor per wallet. Sources: https://www.helius.dev/docs/billing/rate-limits, https://www.helius.dev/docs/api-reference/rpc/http/llms.txt |
| C. Helius webhooks (push, later) | $0 free tier, 5 webhooks, 100k addresses/webhook, 1 credit/event | Real-time, no polling. Needs a public HTTPS endpoint for Zeus to receive posts — the bot currently runs as a local long-polling process, so this is a hosting decision, not a Phase 5 v1 step. Defer. |

**Recommendation: start with B if the user will create a free Helius key,
otherwise A with a small wallet cap and a slow poll (e.g. every 5 min,
1 wallet at a time).** Either way, build behind a provider interface like
the existing DexScreener/RPC providers so the source can be swapped without
rewriting the service. Do not buy the $49/mo Developer plan unless the free
tier is actually exhausted — check credits first.

## Build order

1. Migration 005: `tracked_wallets` (user_id, address, label, notify_on,
   last_seen_signature, created_at) + `wallet_activity` (wallet_id,
   signature, token mint/symbol, side, amount, price_usd, slot/time,
   decoded flag) with dedupe by signature.
2. `src/providers/wallets.ts`: `WalletActivityProvider` interface +
   RPC-polling implementation (`getSignaturesForAddress` with `before`
   cursor, then `getTransaction` / parsed data for the new signatures only).
   Pure decode/classify helpers, unit-testable.
3. `src/services/wallets.ts` (or `src/tracking/`): add/remove/list,
   poll loop, dedupe, store, notify. No Telegram logic here.
4. Telegram handlers in `src/telegram/bot.ts`: replace the `menu:wallets`
   placeholder with list / add (paste address) / detail / remove screens,
   reusing `withNav()` Back + Main Menu.
5. Tests: address validation, dedupe (same signature twice = one row),
   unknown/undecodable tx shown as UNKNOWN, remove stops polling,
   notifications only for tracked wallets, no trade execution path.
   Then typecheck + build + restart, same as Phases 2–4.

## Decisions needed from Goodnews before building

1. Provider: free Helius key (B) or stay on public RPC with a small cap (A)?
2. How many wallets to start with, and how often to check — every 5 min is
   the suggested default; faster needs option B/C.
3. Any specific wallets he already wants tracked (addresses, not names)?
   If he has a list, add them first and use them as the live test.

## Risks / honest limits

- A wallet's on-chain activity is confirmed activity only — it says what
  the wallet did, not why, and not what it will do next.
- Token amounts in a swap need parsing; some transactions will be
  undecodable and must show UNKNOWN, not a guessed side/amount.
- Polling is not real-time. A buy can be minutes old by the time Zeus
  reports it. Say so in the UI; don't imply live alerts until webhooks
  (option C) exist.
- Live Trading stays OFF. Nothing in Phase 5 touches money, keys, or
  signing.
