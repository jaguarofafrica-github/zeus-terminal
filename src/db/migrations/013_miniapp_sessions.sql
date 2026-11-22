-- 013: Phase 8 Mini App sessions.
-- The bot holds a surrogate credential, not the real BotFather token,
-- so the server cannot validate Telegram initData signatures itself.
-- Auth is therefore a bot-minted login code: the chat bot (which IS
-- Telegram-authenticated) mints a single-use 10-minute code, the app
-- exchanges it for a 24h session token, and the server checks the
-- session on every call. Only hashes are stored, never the codes.
CREATE TABLE IF NOT EXISTS miniapp_login_codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code_hash TEXT NOT NULL UNIQUE,
  telegram_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL,
  used_at TEXT
);
CREATE TABLE IF NOT EXISTS miniapp_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash TEXT NOT NULL UNIQUE,
  telegram_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_miniapp_login_codes_code ON miniapp_login_codes(code_hash);
CREATE INDEX IF NOT EXISTS idx_miniapp_sessions_token ON miniapp_sessions(token_hash);
