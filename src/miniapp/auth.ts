import { createHash, createHmac, timingSafeEqual } from "node:crypto";

/**
 * Phase 8 — Telegram Mini App auth.
 *
 * Telegram signs the WebApp launch data (initData) with HMAC-SHA256
 * using SHA256(botToken) as the key. Every Mini App API call must send
 * its initData; the server re-checks the signature, the auth_date
 * freshness, and that the user is the owner. No initData, no access —
 * the token itself never leaves the server.
 */

export interface MiniAppUser {
  id: string;
  username?: string;
  firstName?: string;
}

/**
 * Validate Telegram WebApp initData. Returns the user on success,
 * null on any failure (missing/tampered hash, stale auth_date, bad
 * user payload). `nowSec` is injectable for tests.
 */
export function validateInitData(
  initData: string,
  botToken: string,
  opts: { maxAgeSec?: number; nowSec?: number } = {},
): MiniAppUser | null {
  if (!initData || !botToken) return null;
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(initData);
  } catch {
    return null;
  }
  const hash = params.get("hash");
  if (!hash) return null;
  params.delete("hash");
  const pairs: string[] = [];
  params.forEach((value, key) => pairs.push(`${key}=${value}`));
  pairs.sort();
  const dataCheckString = pairs.join("\n");
  const secret = createHash("sha256").update(botToken).digest();
  const expected = createHmac("sha256", secret)
    .update(dataCheckString)
    .digest("hex");
  const a = Buffer.from(hash, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  const authDate = Number(params.get("auth_date") ?? "");
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const maxAgeSec = opts.maxAgeSec ?? 86_400; // 24h
  if (!Number.isFinite(authDate) || authDate <= 0) return null;
  if (nowSec - authDate > maxAgeSec) return null;
  let user: unknown;
  try {
    user = JSON.parse(params.get("user") ?? "null");
  } catch {
    return null;
  }
  if (!user || typeof user !== "object") return null;
  const id = (user as { id?: unknown }).id;
  if (typeof id !== "number") return null;
  const username = (user as { username?: unknown }).username;
  const firstName = (user as { first_name?: unknown }).first_name;
  return {
    id: String(id),
    username: typeof username === "string" ? username : undefined,
    firstName: typeof firstName === "string" ? firstName : undefined,
  };
}

/**
 * Test helper (and local proof scripts): build a signed initData string
 * the validator accepts, for the given user fields and bot token.
 */
export function signInitData(
  fields: Record<string, string>,
  botToken: string,
): string {
  const pairs = Object.entries(fields)
    .map(([k, v]) => `${k}=${v}`)
    .sort();
  const dataCheckString = pairs.join("\n");
  const secret = createHash("sha256").update(botToken).digest();
  const hash = createHmac("sha256", secret)
    .update(dataCheckString)
    .digest("hex");
  const params = new URLSearchParams(fields);
  params.set("hash", hash);
  return params.toString();
}
