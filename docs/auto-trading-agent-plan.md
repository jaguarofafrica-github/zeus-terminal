# Auto Trading Agent — Plan (Clawd-style: one agent, two ways to trade)

Date: 2026-11-21. Requested by Goodnews after verifying the Phase 7 live proof
in Telegram (live history showed the two confirmed devnet trades).
Inspired by the Clawd bot in the video he shared: "Activate Clawd agent" runs
on autopilot 24/7, scanning and trading the strongest setups on its own, and
pasting a contract address lets the agent handle that trade too.

## Scope — what this build is and is not

- **The agent is a PAPER autopilot.** When activated it scans 24/7 and
  trades the strongest Solana setups on its own in Paper (simulated,
  virtual 10 SOL + 1,000 USDT, real DexScreener prices, Phase 6 risk
  rules and account limits enforced by `PaperTradingEngine.buy`). This
  is the Clawd-style autopilot with play money, so Goodnews can watch
  it work for days and judge its picks before trusting it with real
  money — exactly how every Zeus phase has worked (paper first).
- **Why not live devnet: there is no live route for arbitrary tokens.**
  The only verified live execution route is the SOL/devUSDC Orca pool —
  `LiveEngine.buy` hardcodes the devUSDC mint. Jupiter has no devnet
  route (TOKEN_NOT_TRADABLE) and no other devnet pool is verified, so
  a live "strongest setup" cannot be bought on devnet at all. Live
  auto-trading of arbitrary tokens becomes possible only on mainnet,
  which needs a separate explicit approval plus a code change
  (non-devnet network allowance, Jupiter mainnet route, real SOL
  funding). The agent is written so its execution call can switch to
  live later, but this build is paper-only for auto-trades.
- **Manual buy by contract address:** Paper for any Solana token; Live
  devnet only for devUSDC (the existing live buy flow — pasting the
  devUSDC mint routes to the live confirm screen; any other mint in
  live mode shows plainly that live trading for that token is not
  available on devnet and offers Paper instead).
- **One agent, two ways to trade:**
  1. Auto: toggle ON, the agent scans on a loop and buys the strongest
     setups by itself (Paper).
  2. Manual: paste a contract address, the agent analyses it and handles
     the trade (Paper for any token, Live devnet for devUSDC only,
     confirm screen first for live).
- **Honest limit — scans Solana for trading.** The agent's trading
  scan is Solana-only (New Pairs + Trending) because Paper trading is
  Solana-only. Multi-chain discovery stays available in the manual
  scanner UI; the agent never pretends to trade other chains.

## Strategy (auto mode)

Each cycle (every 5 minutes, same loop pattern as the wallet poll and the
risk checks in `src/index.ts`):

1. Run the Solana scanner with the user's own filters and custom
   thresholds (`ScannerService.runScan`, New Pairs + Trending, force
   refresh; provider caches still apply).
2. Take the top 5 passing tokens by scan score and build the FULL
   preview for each (`buildTokenPreview` — DexScreener + Solana RPC
   mint checks), so warnings are real, not guessed. Previews are
   built SEQUENTIALLY: five parallel RPC mint checks tripped the
   public RPC rate limit (429s) on the first live proof run.
3. A token is a setup ONLY if ALL hold:
   - verdict STRONG (score >= agent min-score setting, default 80);
   - NO critical warnings (mint/freeze authority active, honeypot-style
     flags, top-10 holders > 50% — all block);
   - mint/freeze authority VERIFIED clean — UNKNOWN blocks the trade
     (missing data is never assumed safe; this matters when the public
     RPC rate-limits and the mint check cannot be verified);
   - not already held (no open paper position for that mint);
   - not traded by the agent in the last 24h (no re-buying the same token);
   - pool/token age and liquidity pass the user's thresholds.
4. Pick the single best-scoring setup of the cycle (one buy per cycle max).
5. Buy in Paper with the agent buy amount (setting, default 0.05 SOL
   funding) through `PaperTradingEngine.buy` with a fixed idempotency
   key per cycle+mint, so a retry can never double-trade. The user's
   default risk settings (stop loss, take profit, trailing stop) are
   attached to the new position in the same buy call.
6. Exits are NOT decided by the agent: the existing Phase 6 risk
   checker (running every 30s) sells when SL/TP/trailing fires. One
   exit path only. Who owns the exit: turning Auto Trading ON is the
   permission to buy AND sell autonomously — an agent position sells
   automatically while the agent is ON, whatever the Auto Sell switch
   says. The Auto Sell switch only governs MANUAL positions, and agent
   positions once Auto Trading is OFF (then they are manual positions
   like any other). Corrected 2026-11-21 after the user's correction:
   Auto Trading ON = autonomous buy + sell; OFF = everything manual.

## Limits (all enforced before any agent buy)

- Phase 6 paper account limits are enforced inside
  `PaperTradingEngine.buy` itself: max position $500, max open 5,
  max exposure 80%, daily loss $100, per-trade risk $500, max slippage
  1%, max fee 1%.
- Agent-specific: max agent trades per day (default 10, 0 = unlimited,
  or any custom number 0–50 typed in Agent Settings), 1-minute
  cooldown between agent buys, one buy per cycle, paper SOL balance
  must cover buy + fees, agent auto-pauses after 3 consecutive failures.
- Deactivating the agent stops all agent trading instantly (the loop
  checks the flag every cycle). There is no separate kill switch for
  paper — the Activate toggle IS the switch. Agent never runs while
  deactivated or paused.
- Owner-only, enforced in the service layer (owner Telegram ID
  7092747764). No secrets in any agent screen or log.

## Manual buy by contract address

- New entry point in the Live section and in the Research hub:
  "📋 Buy by Contract" — paste a Solana contract address.
- Flow: DexScreener lookup → full 10-layer preview (score, verdict,
  warnings) → choose Paper or Live devnet → confirm screen with exact
  amounts/fees/slippage → execute. Live confirm is mandatory.
- Paper: any Solana token. Live devnet: devUSDC only — pasting any
  other mint in live mode shows plainly that live trading for that
  token is not available on devnet (no verified pool) and offers Paper
  instead. A token with a critical warning shows the warning on the
  preview and the live buy button is replaced with a plain
  "blocked — high risk" note (paper still allowed, labelled simulated).

## Telegram UI

- New owner-only "🤖 Auto Trading" section (Advanced menu + `/agent`
  command, 11th persistent menu command):
  - Activate / Deactivate toggle (big, Clawd-style).
  - Status card: ON/OFF, mode (Paper — simulated), last scan time,
    cycles run, agent trades today, agent realised PnL, open agent
    positions.
  - Settings: buy amount per trade, max trades/day, min score.
  - Activity log: last 10 agent actions with the reason
    ("bought X — score 86, STRONG", "skipped Y — mint authority active",
    "no setup this cycle").
- Every agent buy sends the owner a Telegram notification with the
  reason and amounts. Agent position sells are notified by the existing
  Phase 6 risk-trigger notifications. A daily summary is sent once per
  day while the agent is ON.

## Data

- Migration `012_agent.sql`:
  - `agent_settings` (one row per owner): enabled, buy_amount_sol,
    max_trades_per_day, min_score, last_scan_at, consecutive_failures,
    paused flag, trades_today, trades_today_date.
  - `agent_activity`: timestamped log (action, mint, symbol, reason,
    trade id, position id, pnl).
  - `trades.source`: 'manual' | 'agent' (default 'manual') — marks
    paper trades the agent made, so its PnL can be tallied honestly.
- All agent decisions are logged with the reason — a skipped token is
  logged too, so "why didn't it buy?" is always answerable.

## Files

- `src/trading/agentStrategy.ts` — pure, testable setup selection
  (score/warning/limits/cooldown checks). No Telegram, no DB writes.
- `src/services/autoTrading.ts` — AgentService: cycle loop, scan →
  strategy → PaperTradingEngine.buy, notifications, daily summary,
  pause logic.
- `src/telegram/bot.ts` + `src/telegram/mainMenu.ts` — agent section,
  toggle, status, settings, activity, "Buy by Contract" flow.
- `src/index.ts` — wire `agentService.startChecking(notify)` like the
  other loops.
- `src/db/migrations/012_agent.sql`.
- `tests/agent.test.ts` — strategy + service gating tests.

## Verification

- Unit tests: only STRONG setups are picked; mint/freeze, top-10 >50%,
  already-held, re-buy <24h, daily cap, cooldown, paused/disabled all
  block; idempotent re-run returns the original trade.
- Full suite must stay green (287 baseline).
- Live check: enable the agent, watch at least one full cycle produce
  a logged decision (trade or a "no setup" entry), confirm the status
  card and activity log in Telegram, confirm a manual CA buy works in
  Paper and that Live devnet refuses non-devUSDC mints plainly.
- Bot restarted detached, single instance, startup log confirms the
  agent loop started.

## After this

- Phase 8 Telegram Mini App and Phase 9 Production Deployment remain
  next on the roadmap, in that order, pending Goodnews's go-ahead.
