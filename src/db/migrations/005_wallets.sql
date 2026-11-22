-- Zeus Phase 5 — Wallet Tracking (tracking ONLY, no auto-trading).
-- tracked_wallets: one row per (user, wallet address). Owner-only to start.
-- wallet_activity: one row per observed signature (dedupe by signature).
-- A wallet's on-chain activity is confirmed activity only — it says what
-- the wallet did, not why, and not what it will do next. Transactions that
-- cannot be decoded are stored with side='UNKNOWN', never invented.

CREATE TABLE IF NOT EXISTS tracked_wallets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  address TEXT NOT NULL,
  label TEXT,
  notify_on INTEGER NOT NULL DEFAULT 1,
  last_seen_signature TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(user_id, address)
);

CREATE INDEX IF NOT EXISTS idx_tracked_wallets_user ON tracked_wallets(user_id);

CREATE TABLE IF NOT EXISTS wallet_activity (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  wallet_id INTEGER NOT NULL REFERENCES tracked_wallets(id) ON DELETE CASCADE,
  signature TEXT NOT NULL UNIQUE,
  token_mint TEXT,
  token_symbol TEXT,
  side TEXT NOT NULL CHECK (side IN ('buy', 'sell', 'UNKNOWN')),
  amount REAL,
  amount_sol REAL,
  amount_usd REAL,
  price_usd REAL,
  slot INTEGER,
  block_time INTEGER,
  decoded INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_wallet_activity_wallet ON wallet_activity(wallet_id);
CREATE INDEX IF NOT EXISTS idx_wallet_activity_time ON wallet_activity(wallet_id, block_time DESC);
