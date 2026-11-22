import { createHash, randomBytes } from "node:crypto";
import type { ZeusDatabase } from "../db/index.js";

/**
 * Phase 8 — Mini App sessions.
 *
 * Why this exists: the bot runs on a credential surrogate, not the real
 * BotFather token, so the Mini App server cannot validate Telegram
 * initData signatures itself (Telegram signs initData with the real
 * token). Auth is therefore a bot-minted login code:
 *
 *   1. The chat bot — which IS Telegram-authenticated — mints a
 *      single-use login code (10 min) for the owner and sends it as a
 *      link:  MINIAPP_URL/?auth=<code>
 *   2. The app exchanges the code once for a session token (24h).
 *   3. The server checks the session token on every API call, and
 *      still requires the owner id on top.
 *
 * Only SHA-256 hashes are stored; the codes and tokens themselves are
 * shown once and never logged. initData validation (auth.ts) stays as
 * the auth path for deployments that hold the real token.
 */

export const LOGIN_CODE_TTL_MINUTES = 10;
export const SESSION_TTL_HOURS = 24;

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Mint a single-use login code for a Telegram user. Returns the code. */
export function mintLoginCode(db: ZeusDatabase, telegramId: string): string {
  const code = randomBytes(24).toString("base64url");
  db.prepare(
    `INSERT INTO miniapp_login_codes (code_hash, telegram_id, expires_at)
     VALUES (?, ?, datetime('now', '+${LOGIN_CODE_TTL_MINUTES} minutes'))`,
  ).run(sha256(code), telegramId);
  return code;
}

/**
 * Exchange a login code for a session token. The code is marked used
 * first, so a replay gets nothing. Returns the session token or null.
 */
export function exchangeLoginCode(db: ZeusDatabase, code: string): string | null {
  if (!code || typeof code !== "string") return null;
  const row = db
    .prepare(
      `SELECT id, telegram_id FROM miniapp_login_codes
       WHERE code_hash = ? AND used_at IS NULL AND expires_at > datetime('now')`,
    )
    .get(sha256(code)) as { id: number; telegram_id: string } | undefined;
  if (!row) return null;
  db.prepare(`UPDATE miniapp_login_codes SET used_at = datetime('now') WHERE id = ?`).run(row.id);
  const token = randomBytes(32).toString("base64url");
  db.prepare(
    `INSERT INTO miniapp_sessions (token_hash, telegram_id, expires_at)
     VALUES (?, ?, datetime('now', '+${SESSION_TTL_HOURS} hours'))`,
  ).run(sha256(token), row.telegram_id);
  return token;
}

/** Validate a session token. Returns the Telegram id or null. */
export function validateSessionToken(db: ZeusDatabase, token: string): string | null {
  if (!token || typeof token !== "string") return null;
  const row = db
    .prepare(
      `SELECT telegram_id FROM miniapp_sessions
       WHERE token_hash = ? AND expires_at > datetime('now')`,
    )
    .get(sha256(token)) as { telegram_id: string } | undefined;
  return row?.telegram_id ?? null;
}

/** Revoke all sessions for a user (logout everywhere). */
export function revokeSessions(db: ZeusDatabase, telegramId: string): void {
  db.prepare(`DELETE FROM miniapp_sessions WHERE telegram_id = ?`).run(telegramId);
}
