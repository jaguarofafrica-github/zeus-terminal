-- Zeus Phase 4 — Developer Mode flag on users.
-- Idempotent: applied by src/db/index.ts only when the column is missing.
-- Fresh installs already get the column from 001_initial.sql.
ALTER TABLE users ADD COLUMN developer_mode INTEGER NOT NULL DEFAULT 0;
