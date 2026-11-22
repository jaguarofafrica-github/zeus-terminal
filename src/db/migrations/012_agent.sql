-- Zeus — Auto Trading Agent (Paper autopilot).
-- The agent scans Solana on a loop and trades the strongest setups on
-- its own in PAPER (simulated). It never trades live: the only verified
-- live route is the SOL/devUSDC devnet pool, so there is no live
-- "strongest setup" to buy. Live auto-trading needs mainnet, which is
-- a separate decision.
--   agent_settings: one row per owner (telegram_id PK). The Activate
--     toggle IS the switch — deactivating stops all agent trading.
--   agent_activity: timestamped log of every agent decision, with the
--     reason, so "why didn't it buy?" is always answerable.
--   trades.source (added by db/index.ts guarded ALTER): 'manual' or
--     'agent' — marks paper trades the agent made, so its PnL is honest.

CREATE TABLE IF NOT EXISTS agent_settings (
  telegram_id TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 0,
  buy_amount_sol REAL NOT NULL DEFAULT 0.05,
  max_trades_per_day INTEGER NOT NULL DEFAULT 10,
  min_score INTEGER NOT NULL DEFAULT 80,
  stop_loss_pct REAL NOT NULL DEFAULT 20,
  take_profit_pct REAL NOT NULL DEFAULT 50,
  paused INTEGER NOT NULL DEFAULT 0,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_scan_at TEXT,
  cycles_run INTEGER NOT NULL DEFAULT 0,
  trades_today INTEGER NOT NULL DEFAULT 0,
  trades_today_date TEXT,
  last_summary_date TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS agent_activity (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  telegram_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('buy', 'skip', 'scan', 'error', 'pause', 'resume')),
  mint TEXT,
  symbol TEXT,
  reason TEXT NOT NULL,
  trade_id INTEGER,
  position_id INTEGER,
  pnl_usd REAL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_agent_activity_user ON agent_activity(telegram_id, created_at);
