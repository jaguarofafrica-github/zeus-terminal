import { readFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import { logger } from "../utils/logger.js";

export type ZeusDatabase = Database.Database;

function hasColumn(db: ZeusDatabase, table: string, column: string): boolean {
  const rows = db
    .prepare(`PRAGMA table_info(${table})`)
    .all() as { name: string }[];
  return rows.some((r) => r.name === column);
}

function applyMigrationFile(db: ZeusDatabase, filePath: string): void {
  if (!existsSync(filePath)) return;
  db.exec(readFileSync(filePath, "utf-8"));
}

/** Open (and create if needed) the SQLite database and apply migrations. */
export function openDatabase(dbPath: string): ZeusDatabase {
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");

  const migrationsDir = new URL("./migrations/", import.meta.url).pathname;
  applyMigrationFile(db, join(migrationsDir, "001_initial.sql"));

  // 002: add PnL columns if missing (idempotent for existing Phase 1 DBs).
  if (!hasColumn(db, "trades", "realised_pnl_usd")) {
    db.exec("ALTER TABLE trades ADD COLUMN realised_pnl_usd REAL NOT NULL DEFAULT 0");
  }
  if (!hasColumn(db, "trades", "usd_value")) {
    db.exec("ALTER TABLE trades ADD COLUMN usd_value REAL");
  }
  if (!hasColumn(db, "positions", "realised_pnl_usd")) {
    db.exec(
      "ALTER TABLE positions ADD COLUMN realised_pnl_usd REAL NOT NULL DEFAULT 0",
    );
  }
  // Keep the SQL file as the source of truth for fresh installs / review.
  applyMigrationFile(db, join(migrationsDir, "002_paper_pnl.sql"));

  // 003: Phase 3 scanner history + settings (CREATE TABLE IF NOT EXISTS).
  applyMigrationFile(db, join(migrationsDir, "003_scanner.sql"));

  // 004: Phase 4 Developer Mode flag (only if missing — 001 already
  // declares it for fresh installs).
  if (!hasColumn(db, "users", "developer_mode")) {
    applyMigrationFile(db, join(migrationsDir, "004_developer_mode.sql"));
  }

  // 005: Phase 5 Wallet Tracking tables (CREATE TABLE IF NOT EXISTS).
  applyMigrationFile(db, join(migrationsDir, "005_wallets.sql"));

  // 006: Phase 6 Risk Management — risk_settings + position_risk_rules
  // (CREATE TABLE IF NOT EXISTS).
  applyMigrationFile(db, join(migrationsDir, "006_risk.sql"));

  // 007: Trojan-style Trading Settings + Simple/Advanced mode
  // (CREATE TABLE IF NOT EXISTS).
  applyMigrationFile(db, join(migrationsDir, "007_settings.sql"));

  // 008: Scan filters — chain / timeframe / DEX source per user
  // (CREATE TABLE IF NOT EXISTS) + chain_id on scan_history.
  applyMigrationFile(db, join(migrationsDir, "008_scan_filters.sql"));
  if (!hasColumn(db, "scan_history", "chain_id")) {
    db.exec("ALTER TABLE scan_history ADD COLUMN chain_id TEXT NOT NULL DEFAULT 'solana'");
  }

  // 009: Research features (TTF / Phanes / Rick) — favorites, first-seen /
  // ATH tracking, token alerts (CREATE TABLE IF NOT EXISTS).
  applyMigrationFile(db, join(migrationsDir, "009_research.sql"));

  // 010: Customizable scanner thresholds — one column per threshold on the
  // per-user scan_filters table (guarded ALTERs: SQLite has no
  // ADD COLUMN IF NOT EXISTS). Defaults equal the old hardcoded values.
  if (!hasColumn(db, "scan_filters", "min_liquidity_usd")) {
    db.exec("ALTER TABLE scan_filters ADD COLUMN min_liquidity_usd REAL NOT NULL DEFAULT 8000");
  }
  if (!hasColumn(db, "scan_filters", "min_mcap_usd")) {
    db.exec("ALTER TABLE scan_filters ADD COLUMN min_mcap_usd REAL NOT NULL DEFAULT 50000");
  }
  if (!hasColumn(db, "scan_filters", "max_mcap_usd")) {
    db.exec("ALTER TABLE scan_filters ADD COLUMN max_mcap_usd REAL NOT NULL DEFAULT 5000000");
  }
  if (!hasColumn(db, "scan_filters", "min_volume_usd")) {
    db.exec("ALTER TABLE scan_filters ADD COLUMN min_volume_usd REAL NOT NULL DEFAULT 40000");
  }
  if (!hasColumn(db, "scan_filters", "min_buys")) {
    db.exec("ALTER TABLE scan_filters ADD COLUMN min_buys INTEGER NOT NULL DEFAULT 10");
  }
  if (!hasColumn(db, "scan_filters", "max_age_hours")) {
    db.exec("ALTER TABLE scan_filters ADD COLUMN max_age_hours REAL");
  }
  if (!hasColumn(db, "scan_filters", "max_top10_share_pct")) {
    db.exec("ALTER TABLE scan_filters ADD COLUMN max_top10_share_pct REAL");
  }

  // 011: Phase 7 Live Trading (devnet only) — live_wallets (encrypted
  // keys), live_settings (toggle + kill switch), live_positions,
  // live_trades (with tx signature + idempotency key),
  // live_position_risk_rules (CREATE TABLE IF NOT EXISTS).
  applyMigrationFile(db, join(migrationsDir, "011_live.sql"));

  // 012: Auto Trading Agent (Paper autopilot) — agent_settings,
  // agent_activity, and trades.source ('manual' | 'agent').
  applyMigrationFile(db, join(migrationsDir, "012_agent.sql"));
  if (!hasColumn(db, "trades", "source")) {
    db.exec("ALTER TABLE trades ADD COLUMN source TEXT NOT NULL DEFAULT 'manual'");
  }

  // 013: Phase 8 Mini App sessions — bot-minted login codes (single-use,
  // 10 min) exchanged for session tokens (24h). Only hashes are stored.
  applyMigrationFile(db, join(migrationsDir, "013_miniapp_sessions.sql"));

  // 014: Scalping retune — trailing_stop_pct on agent_settings (0 = off).
  applyMigrationFile(db, join(migrationsDir, "014_agent_scalp.sql"));
  if (!hasColumn(db, "agent_settings", "trailing_stop_pct")) {
    db.exec("ALTER TABLE agent_settings ADD COLUMN trailing_stop_pct REAL NOT NULL DEFAULT 5");
  }

  logger.info({ dbPath }, "Database opened, migrations applied");
  return db;
}

/** Create the DB tables directly from SQL (used by tests with :memory:). */
export function openTestDatabase(): ZeusDatabase {
  return openDatabase(":memory:");
}
