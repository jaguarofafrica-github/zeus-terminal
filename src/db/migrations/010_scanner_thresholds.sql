-- Zeus — Customizable scanner thresholds, per user.
-- Extends scan_filters (created in 008) with one threshold column per
-- setting. Defaults equal the old hardcoded scanner behaviour exactly,
-- so nothing changes until the user edits a value.
--   min_liquidity_usd / min_mcap_usd / max_mcap_usd / min_volume_usd /
--   min_buys: the base thresholds (volume and buys apply to the chosen
--   window; the 1h window scales them down as before).
--   max_age_hours / max_top10_share_pct: NULL = off (no filter), matching
--   the old behaviour, which had neither filter.
-- Applied with guarded ALTERs in src/db/index.ts (SQLite has no
-- ADD COLUMN IF NOT EXISTS); this file is the source of truth for
-- fresh installs / review.

ALTER TABLE scan_filters ADD COLUMN min_liquidity_usd REAL NOT NULL DEFAULT 8000;
ALTER TABLE scan_filters ADD COLUMN min_mcap_usd REAL NOT NULL DEFAULT 50000;
ALTER TABLE scan_filters ADD COLUMN max_mcap_usd REAL NOT NULL DEFAULT 5000000;
ALTER TABLE scan_filters ADD COLUMN min_volume_usd REAL NOT NULL DEFAULT 40000;
ALTER TABLE scan_filters ADD COLUMN min_buys INTEGER NOT NULL DEFAULT 10;
ALTER TABLE scan_filters ADD COLUMN max_age_hours REAL;
ALTER TABLE scan_filters ADD COLUMN max_top10_share_pct REAL;
