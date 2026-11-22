-- Zeus Phase 6 — Advanced Risk Management (Paper Trading ONLY).
-- risk_settings: one row per user, upserted on first read.
--   A limit of 0 means "off" (unlimited) for the USD / count limits.
--   max_exposure_pct 100 means "no effective cap".
-- position_risk_rules: one active rule set per open position.
--   stop_loss_pct / take_profit_pct are % moves from the position's
--   average entry price. take_profit_sell_pct is the % of the position
--   sold when take-profit triggers (partial take profit).
--   trailing_stop_pct trails the highest price seen since the rule was
--   set (trailing_high_price_usd, ratchets up only, never down).
--   status 'triggered' is terminal for that rule set — a rule fires once.
--   Triggers are SIMULATED paper sells, checked on price polls; they are
--   NOT guaranteed fills. Nothing here touches live trading or real money.

CREATE TABLE IF NOT EXISTS risk_settings (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  max_position_size_usd REAL NOT NULL DEFAULT 500,
  max_open_positions INTEGER NOT NULL DEFAULT 5,
  max_exposure_pct REAL NOT NULL DEFAULT 80,
  daily_loss_limit_usd REAL NOT NULL DEFAULT 100,
  per_trade_risk_usd REAL NOT NULL DEFAULT 100,
  max_slippage_bps INTEGER NOT NULL DEFAULT 100,
  max_fee_bps INTEGER NOT NULL DEFAULT 100,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS position_risk_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  position_id INTEGER NOT NULL UNIQUE REFERENCES positions(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  stop_loss_pct REAL,
  stop_loss_price REAL,
  take_profit_pct REAL,
  take_profit_price REAL,
  take_profit_sell_pct REAL NOT NULL DEFAULT 100,
  trailing_stop_pct REAL,
  trailing_high_price_usd REAL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'triggered', 'cancelled')),
  triggered_reason TEXT,
  triggered_price_usd REAL,
  triggered_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_position_risk_rules_user ON position_risk_rules(user_id);
CREATE INDEX IF NOT EXISTS idx_position_risk_rules_status ON position_risk_rules(status);
