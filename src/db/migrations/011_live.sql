-- Zeus Phase 7 — Live Trading (DEVNET ONLY in this build).
-- Strictly separate from paper tables: live trades never touch paper
-- balances and vice versa. Mainnet is code-gated off; the network column
-- exists so a future phase can add it explicitly — this build only ever
-- writes 'devnet'.
--   live_wallets: one devnet keypair per owner, secret AES-256-GCM
--     encrypted (see src/security/wallet.ts). NEVER store plaintext keys.
--   live_settings: per-user live toggle + kill switch (both default OFF).
--   live_positions: one open position per (user, mint). Only devUSDC in
--     this build — the only verified devnet pool is SOL/devUSDC.
--   live_trades: every executed live trade, with tx signature and an
--     idempotency key (UNIQUE) so double-taps cannot double-trade.
--   live_position_risk_rules: mirrors position_risk_rules (006) for live
--     positions. A rule fires once; triggers are checked every 60s.

CREATE TABLE IF NOT EXISTS live_wallets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  telegram_id TEXT NOT NULL UNIQUE,
  public_address TEXT NOT NULL,
  secret_key_enc TEXT NOT NULL,
  network TEXT NOT NULL DEFAULT 'devnet',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS live_settings (
  telegram_id TEXT PRIMARY KEY,
  live_enabled INTEGER NOT NULL DEFAULT 0,
  kill_switch INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS live_positions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  telegram_id TEXT NOT NULL,
  mint TEXT NOT NULL,
  symbol TEXT,
  quantity REAL NOT NULL DEFAULT 0,
  avg_entry_price_usd REAL NOT NULL,
  sol_paid_total REAL NOT NULL DEFAULT 0,
  network TEXT NOT NULL DEFAULT 'devnet',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(user_id, mint)
);

CREATE TABLE IF NOT EXISTS live_trades (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  telegram_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  side TEXT NOT NULL CHECK (side IN ('buy', 'sell')),
  mint TEXT NOT NULL,
  symbol TEXT,
  quantity REAL NOT NULL,
  sol_amount REAL NOT NULL,
  price_usd_per_token REAL,
  fee_lamports INTEGER,
  slippage_bps INTEGER,
  tx_signature TEXT,
  status TEXT NOT NULL DEFAULT 'confirmed',
  network TEXT NOT NULL DEFAULT 'devnet',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS live_position_risk_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  position_id INTEGER NOT NULL UNIQUE REFERENCES live_positions(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL,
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

CREATE INDEX IF NOT EXISTS idx_live_trades_user ON live_trades(user_id);
CREATE INDEX IF NOT EXISTS idx_live_positions_user ON live_positions(user_id);
CREATE INDEX IF NOT EXISTS idx_live_position_risk_rules_user ON live_position_risk_rules(user_id);
CREATE INDEX IF NOT EXISTS idx_live_position_risk_rules_status ON live_position_risk_rules(status);
