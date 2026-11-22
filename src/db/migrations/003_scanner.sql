-- Zeus Phase 3 — Token Scanner history + settings.
-- scan_history: one row per pair per scan run (snapshot, not live data).
-- scanner_settings: single-row (id=1) JSON config; defaults live in code.

CREATE TABLE IF NOT EXISTS scan_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scan_kind TEXT NOT NULL CHECK (scan_kind IN ('new', 'trending', 'all')),
  mint_address TEXT NOT NULL,
  pair_address TEXT NOT NULL,
  symbol TEXT,
  price_usd REAL,
  market_cap_usd REAL,
  liquidity_usd REAL,
  volume_usd_24h REAL,
  buys_24h INTEGER,
  sells_24h INTEGER,
  price_change_h1 REAL,
  categories TEXT NOT NULL DEFAULT '[]',
  passed_filters INTEGER NOT NULL DEFAULT 0,
  scanned_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_scan_history_pair ON scan_history(pair_address);
CREATE INDEX IF NOT EXISTS idx_scan_history_kind_time ON scan_history(scan_kind, scanned_at);

CREATE TABLE IF NOT EXISTS scanner_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  config_json TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
