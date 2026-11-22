-- Zeus — Trojan-style Trading Settings + Simple/Advanced mode (Paper ONLY).
-- trading_settings: one row per user, upserted on first read.
--   speed: Fast / Turbo / Eco. In paper this only sets the SIMULATED
--     priority-fee preset (Fast 0.0015 SOL, Turbo 0.003 SOL, Eco 0.0005 SOL).
--     Priority fee and tip are simulated display values only — the paper
--     engine never charges them and never sends a real transaction.
--   buy_slippage_bps / sell_slippage_bps: caps on the simulated slippage
--     the paper engine uses (engine default 50 bps = 0.5%). The Phase 6
--     account max-slippage cap still applies on top.
--   confirm_trades: when OFF, a buy skips the confirm screen.
--   pnl_cards: when OFF, the PnL Card block is omitted from sell receipts
--     and the Portfolio screen.
--   chart_previews: when OFF, token previews omit the momentum/activity block.
--   sell_protection: when ON, selling more than 75% of a position needs an
--     extra confirm tap.
--   mev_protect: paper only — stored flag, shown as "simulated — no effect
--     on paper fills". Never claimed as real protection.
--   auto_buy / auto_sell: both OFF by default. Auto Sell OFF means Phase 6
--     risk triggers only NOTIFY and never sell; ON means they execute the
--     simulated paper sell as before.
--   ui_mode: Simple shows Buy / Sell / Token Scanner / Portfolio /
--     Trading Settings / Help only. Advanced shows the full menu.
--     Developer Mode stays owner-only and is separate from Advanced Mode.
-- Nothing here touches live trading, real wallets, private keys or seeds.

CREATE TABLE IF NOT EXISTS trading_settings (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  speed TEXT NOT NULL DEFAULT 'fast' CHECK (speed IN ('fast', 'turbo', 'eco')),
  priority_fee_sol REAL NOT NULL DEFAULT 0.0015,
  tip_sol REAL NOT NULL DEFAULT 0.0015,
  default_buy_amount_sol REAL NOT NULL DEFAULT 0.5,
  buy_slippage_bps INTEGER NOT NULL DEFAULT 50,
  sell_slippage_bps INTEGER NOT NULL DEFAULT 50,
  confirm_trades INTEGER NOT NULL DEFAULT 1,
  pnl_cards INTEGER NOT NULL DEFAULT 1,
  chart_previews INTEGER NOT NULL DEFAULT 1,
  sell_protection INTEGER NOT NULL DEFAULT 1,
  mev_protect INTEGER NOT NULL DEFAULT 0,
  auto_buy INTEGER NOT NULL DEFAULT 0,
  auto_sell INTEGER NOT NULL DEFAULT 0,
  ui_mode TEXT NOT NULL DEFAULT 'simple' CHECK (ui_mode IN ('simple', 'advanced')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
