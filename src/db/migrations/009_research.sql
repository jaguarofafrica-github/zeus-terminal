-- Zeus — Research features (TTF / Phanes / Rick, paper-safe).
-- All three bots are RESEARCH bots: they scan and report, they never
-- trade. So Zeus takes their research features only. No live trading,
-- no real wallets, no private keys anywhere in this migration.
--
-- favorites: tokens the user starred from a preview (Rick /f).
-- token_first_seen: first FDV/price Zeus ever saw for a token the user
--   scanned or previewed, plus its all-time high since then — the data
--   behind the ATH board (Rick /ga). One row per user + chain + mint.
-- token_alerts: per-token price alerts (TTF fund/tax alerts, Phanes
--   migration/X alerts, Rick-style price watch). Fire-once: a fired
--   alert is marked 'fired' BEFORE the notification goes out, so a
--   crash or a slow notify can never double-fire it.
--   kind: price_above / price_below (target_price_usd), pct_move
--   (base_price_usd at creation, pct threshold either direction),
--   ath (fires when the price beats the stored ATH).
-- telegram_id is stored on the alert row so the 60s checker can notify
-- without joining the users table.

CREATE TABLE IF NOT EXISTS favorites (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  chain_id TEXT NOT NULL DEFAULT 'solana',
  mint_address TEXT NOT NULL,
  symbol TEXT,
  name TEXT,
  added_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (user_id, chain_id, mint_address)
);

CREATE INDEX IF NOT EXISTS idx_favorites_user ON favorites(user_id, added_at DESC);

CREATE TABLE IF NOT EXISTS token_first_seen (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  chain_id TEXT NOT NULL DEFAULT 'solana',
  mint_address TEXT NOT NULL,
  symbol TEXT,
  first_seen_fdv_usd REAL,
  first_seen_price_usd REAL,
  first_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
  ath_fdv_usd REAL,
  ath_price_usd REAL,
  ath_at TEXT,
  PRIMARY KEY (user_id, chain_id, mint_address)
);

CREATE INDEX IF NOT EXISTS idx_first_seen_user ON token_first_seen(user_id, first_seen_at DESC);

CREATE TABLE IF NOT EXISTS token_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  telegram_id TEXT NOT NULL,
  chain_id TEXT NOT NULL DEFAULT 'solana',
  mint_address TEXT NOT NULL,
  symbol TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('price_above', 'price_below', 'pct_move', 'ath')),
  target_price_usd REAL,
  base_price_usd REAL,
  pct REAL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'fired', 'cancelled')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  fired_at TEXT,
  fired_price_usd REAL
);

CREATE INDEX IF NOT EXISTS idx_token_alerts_active ON token_alerts(status, chain_id, mint_address);
CREATE INDEX IF NOT EXISTS idx_token_alerts_user ON token_alerts(user_id, created_at DESC);
