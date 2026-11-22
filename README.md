# Zeus Terminal — Solana Telegram Trading Terminal

> **We're All Gonna Make It.**
> Telegram-first Solana DEX trading terminal. Paper Trading first.
> **Live Trading is DISABLED and must stay disabled until the product owner explicitly approves Phase 7.**
> Formerly called WAGMI — renamed to Zeus on 2026-11-21, before the Telegram bot was created. Telegram bot: **Zeus Terminal** — @ZeusTerminalBot. The workspace folder is still `~/workspace/wagmi` for now; branding inside the code/docs is Zeus Terminal.

## Status: Trojan-style settings + Simple/Advanced modes + persistent menu (complete, tested; 180 tests passing)

This is a brand-new project, started from zero. What exists now:

- Modular TypeScript + Node.js (20+) project structure
- grammY Telegram bot with /start, /help, /portfolio and wired Buy / Sell / Portfolio / Open Positions / Trade History (Paper Trading, message editing, confirmation screens, idempotency)
- SQLite database with migrations 001 + 002 (users, paper_balances, positions, trades + realised PnL / USD-value columns)
- Real DexScreener HTTP provider (price, mcap, FDV, liquidity, volume, buys/sells, price changes, DEX/pair, age; 30s cache, 8s timeout, 1 retry) and read-only Solana RPC provider (mint/freeze authority, supply, largest accounts)
- Paper Trading engine — virtual 10 SOL + 1,000 USDT, SOL/USDT funding, simulated fee (30 bps) + slippage (50 bps), cost basis, partial exits, realised/unrealised PnL in USD, portfolio valuation, atomic transactions, idempotency keys
- Transparent token scoring (0–100 with reasons) + security warnings that can cap the score at 60; missing data shown as UNKNOWN, never as a pass
- Advanced Token Analysis (Phase 4): 10-layer research score (liquidity depth, volume, buy/sell pressure, activity, momentum, age, holder distribution, liquidity stability, security, market structure), h1/h6 volume + transactions, token program (SPL Token / Token-2022), largest-holder + top-10 concentration, FDV/MCAP and volume/liquidity signals, verdict (STRONG / WATCH / WEAK / HIGH RISK); holder count stays UNKNOWN (no RPC endpoint). Developer Mode (Phase 4): real owner-only toggle persisted in users.developer_mode (migration 004), main-menu badge, health diagnostics card (providers, DB, scanner cache, paper engine, uptime) with no secrets.
- Wallet Tracking (Phase 5): add/remove/label wallets (owner-only, max 10), public-RPC polling every 5 min (one wallet at a time, 10 sigs / 5 tx fetches per wallet per poll), dedupe by signature, buy/sell decoding from token-balance changes, UNKNOWN for undecodable txs, Telegram activity notifications, activity counts only (no "smart wallet" verdict). Tracking only — never trades, no copy trading.
- Dual-currency display: buy/sell receipts, portfolio and positions show amounts in both SOL and USDT (live SOL price from DexScreener wSOL, 60s cache, UNKNOWN if unavailable).
- Advanced Risk Management (Phase 6): stop loss, take profit (incl. partial), trailing stop per position — checked every 60s on the live price, simulated paper sells + Telegram alerts, a rule fires once; account limits enforced before a buy (max position size $500, max 5 open positions, 80% max exposure, $100 daily loss, $500 per-trade risk, 1% max slippage/fee). Paper only — triggers are NOT guaranteed fills.
- Trojan-style Trading Settings + modes + persistent menu (paper-only): persistent Telegram menu (/start /help /status /wallet /balance /positions /history /settings, registered with setMyCommands); Trading Settings screen with Speed (Fast/Turbo/Eco → simulated priority-fee presets 0.0015/0.003/0.0005 SOL), simulated priority fee + tip, default buy-amount presets (0.1–10 SOL), buy/sell slippage caps, and toggles (Confirm Trades, PnL Cards, Chart Previews, Sell Protection, MEV Protect simulated, Auto Buy, Auto Sell — default OFF, so risk triggers notify only until turned ON); Simple Mode (Buy/Sell/Scanner/Portfolio/Settings/Help) vs Advanced Mode (full menu), Developer Mode still owner-only and separate; PnL Cards on sell receipts and Portfolio; Sell Protection extra confirm over 75%. All paper-only — no live trading, no real wallets, no private keys.
- 180 Vitest tests (smoke + paper engine + scoring/preview + scanner + Phase 4 analysis + Developer Mode + wallets + dual-currency + Phase 6 risk + settings/modes/menu) — all passing
- Token Scanner (Phase 3): DexScreener latest profiles + top boosted tokens (Solana only), filters (liquidity $8k+, mcap $50k–$5M, 24h volume $40k+, buys 10+), classification (new ≤72h / trending / high-volume / buy-pressure / liquidity-growth vs previous scan), 60s cache, scan history in SQLite (migration 003), Telegram Token Scanner / New Pairs / Trending buttons with tap-to-preview. A scan never buys anything. Boosted tokens are labelled as promoted listings, not endorsements.
- Strict TypeScript, structured logging (pino), env validation (zod)

What does **NOT** exist yet:

- Telegram bot verified live 2026-11-21: getMe ok, @ZeusTerminalBot (id 9126351426), long polling running — test with /start in Telegram
- No live trading, no wallet creation/import, no private keys or seed phrases — Phase 7 only, with explicit approval

Inspired by the *functionality* of Trojan / Photon (reference only — no copied code or branding), and by the Grok Bot copy-trading funnel and MemeSwarm discovery + 10-layer research ideas shown to the team. Zeus Terminal is Solana-only and Telegram-first.

## Architecture

```
src/
  index.ts          Entry point — loads config, enforces Live Trading OFF, starts bot
  config/           Env parsing & validation (zod)
  telegram/         grammY bot, handlers, main menu — UI layer only, no business logic
  services/         Business logic (shared by Telegram bot and future Mini App)
  trading/          Paper Trading engine (real, Phase 2)
  scanner/          Token discovery (real, Phase 3)
  analysis/         Token analysis & scoring (real, Phase 2; advanced checks in Phase 4)
  providers/        DexScreener (real HTTP) / Solana RPC (read-only)
  db/               SQLite + migrations
  security/         Input validation, developer-mode auth (stub)
  utils/            Logger and helpers
tests/              Vitest smoke test
```

Core rule: Telegram handlers call services. Services call providers and the database. No business logic lives in Telegram handlers.

## Setup

Prerequisites: Node.js 20+ and npm.

```bash
cd ~/workspace/wagmi   # folder stays `wagmi` for now; branding is Zeus Terminal
npm install
cp .env.example .env
# Edit .env and paste your Telegram BotFather token as TELEGRAM_BOT_TOKEN=
# Leave LIVE_TRADING_ENABLED=false
npm run typecheck
npm test
npm run build
npm start
```

Without `TELEGRAM_BOT_TOKEN` set, `npm start` logs a warning and exits cleanly — it does **not** attempt to connect to Telegram, and it does not claim to be running.

## Paper Trading defaults

- Default virtual balance: **10 SOL + 1,000 USDT** (configurable, Phase 2)
- Funding currency per trade: SOL or USDT
- All paper trades are simulated. They never execute a real blockchain transaction.

## Security

- Never commit `.env`, `*.db`, or `data/`. See `.gitignore`.
- Never put a Telegram bot token, private key, or seed phrase in code, in git, or in chat.
- Developer Mode is protected by backend authorisation, not just by hiding a button (to be enforced in Phase 1 completion).
- Missing security data is shown as `UNKNOWN`, never as a pass.

## Roadmap

- Phase 1 — Foundation (done)
- Phase 2 — Paper Trading (done)
- Phase 3 — Token Scanner (done, tested — restart the bot process to use it in Telegram)
- Phase 4 — Advanced Token Analysis (done, tested, live)
- Phase 5 — Wallet Tracking (done, tested, live)
- Phase 6 — Advanced Risk Management (done, tested — restart the bot process to use it in Telegram)
- Phase 7 — Live Trading (explicit owner approval required — NOT automatic)
- Phase 8 — Telegram Mini App
- Phase 9 — Production Deployment

## Costs

Zero paid services in Phase 1. DexScreener (free tier) and the public Solana RPC are the starting providers. No paid indexer or hosting is required to scaffold and test locally.
