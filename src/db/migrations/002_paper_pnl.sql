-- Zeus Phase 2 — add PnL / USD-value columns for accurate accounting.
-- Idempotent: columns are added only if they do not already exist.
-- This migration is applied by src/db/index.ts which checks PRAGMA table_info
-- before each ALTER, so re-running it on an existing Phase 1 database is safe.

-- trades: realised PnL (USD) and USD value of the trade, for history / performance.
-- positions: cumulative realised PnL (USD) for the position.
