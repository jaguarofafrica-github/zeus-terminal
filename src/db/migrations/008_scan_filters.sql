-- Zeus — Scan filters: chain / timeframe / DEX source, per user.
-- scan_filters: one row per user, upserted on first read.
--   chain: DexScreener chainId slug (solana / bsc / ethereum / base /
--     arbitrum / ton). Robinhood is NOT a chain and is never stored.
--   timeframe: 1h / 6h / 24h — the window a scan covers.
--   dex_source: "all" or a DexScreener dexId valid for the chain
--     (e.g. pumpfun / pumpswap / raydium on Solana).
-- scan_history gains chain_id so a past scan can say which chain it ran on.
-- Scanning is read-only discovery; paper trading stays Solana-only.

CREATE TABLE IF NOT EXISTS scan_filters (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  chain TEXT NOT NULL DEFAULT 'solana'
    CHECK (chain IN ('solana', 'bsc', 'ethereum', 'base', 'arbitrum', 'ton')),
  timeframe TEXT NOT NULL DEFAULT '24h' CHECK (timeframe IN ('1h', '6h', '24h')),
  dex_source TEXT NOT NULL DEFAULT 'all',
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
