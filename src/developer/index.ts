/**
 * Developer Mode — Phase 4 (Zeus).
 *
 * A REAL toggle, not a placeholder: per-user mode persisted in the
 * `users.developer_mode` column (migration 004), shown as a badge on
 * the main menu, and gating a diagnostics health card.
 *
 * Protection is backend authorization, not button-hiding: only the
 * owner Telegram id can enable it. The owner id comes from
 * OWNER_TELEGRAM_ID env/config (default: the product owner).
 * Diagnostics never include secrets — no tokens, keys, RPC URLs,
 * database paths or full DB contents, only statuses and counts.
 */
import type { ZeusDatabase } from "../db/index.js";
import type { MarketDataProvider } from "../providers/dexscreener.js";
import type { RpcProvider } from "../providers/rpc.js";
import { DIVIDER } from "../utils/format.js";

/** Product owner (Goodnews, @jaguarofafrica1). Default when
 * OWNER_TELEGRAM_ID is not set in the environment. */
export const DEFAULT_OWNER_TELEGRAM_ID = "7092747764";

export const APP_VERSION = "0.1.0";
export const APP_PHASE = "Phase 5 Wallet Tracking";

const WSOL_MINT = "So11111111111111111111111111111111111111112";

/** Owner check — pure, so it is easy to test. */
export function isOwner(telegramId: string, ownerTelegramId: string): boolean {
  return telegramId !== "" && telegramId === ownerTelegramId;
}

export function formatUptime(uptimeSeconds: number): string {
  const s = Math.max(0, Math.floor(uptimeSeconds));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `${h}h ${m}m`;
}

export interface Diagnostics {
  uptime: string;
  liveTradingEnabled: boolean;
  dexscreener: { status: "OK" | "UNAVAILABLE"; detail: string };
  rpc: { status: "OK" | "UNAVAILABLE"; detail: string };
  database: { status: "OK" | "UNAVAILABLE"; detail: string };
  scannerCache: { entries: number; kinds: string[] };
  paperEngine: { status: "OK"; detail: string };
}

export interface DiagnosticsDeps {
  market: MarketDataProvider;
  rpc: RpcProvider | null;
  db: ZeusDatabase;
  /** Scanner cache snapshot — pass scanner.cacheStatus(). */
  scannerCache: { entries: number; kinds: string[] };
  liveTradingEnabled: boolean;
  uptimeSeconds: number;
}

/** Run a probe with a timeout so one slow provider cannot hang the screen. */
async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error("probe timed out")), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Collect health diagnostics. Best-effort: every probe is isolated, so
 * a failing provider reports UNAVAILABLE instead of throwing.
 * Nothing secret is collected — statuses and counts only.
 */
export async function collectDiagnostics(deps: DiagnosticsDeps): Promise<Diagnostics> {
  const [dex, rpcRes, dbRes] = await Promise.all([
    (async () => {
      try {
        const price = await withTimeout(deps.market.getSolPriceUsd(), 10_000);
        return price && price > 0
          ? { status: "OK" as const, detail: `SOL $${price.toFixed(2)}` }
          : { status: "UNAVAILABLE" as const, detail: "no SOL price" };
      } catch {
        return { status: "UNAVAILABLE" as const, detail: "request failed" };
      }
    })(),
    (async () => {
      if (!deps.rpc) return { status: "UNAVAILABLE" as const, detail: "not configured" };
      try {
        const info = await withTimeout(deps.rpc.getMintInfo(WSOL_MINT), 10_000);
        return info.verified
          ? { status: "OK" as const, detail: "wSOL mint verified" }
          : { status: "UNAVAILABLE" as const, detail: "could not verify" };
      } catch {
        return { status: "UNAVAILABLE" as const, detail: "request failed" };
      }
    })(),
    (async () => {
      try {
        const tables = deps.db
          .prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table'")
          .get() as { n: number };
        const users = deps.db
          .prepare("SELECT COUNT(*) AS n FROM users")
          .get() as { n: number };
        return {
          status: "OK" as const,
          detail: `${tables.n} tables • ${users.n} user${users.n === 1 ? "" : "s"}`,
        };
      } catch {
        return { status: "UNAVAILABLE" as const, detail: "query failed" };
      }
    })(),
  ]);

  return {
    uptime: formatUptime(deps.uptimeSeconds),
    liveTradingEnabled: deps.liveTradingEnabled,
    dexscreener: dex,
    rpc: rpcRes,
    database: dbRes,
    scannerCache: deps.scannerCache,
    paperEngine: { status: "OK", detail: "paper engine ready" },
  };
}

function statusIcon(status: "OK" | "UNAVAILABLE"): string {
  return status === "OK" ? "🟢 OK" : "🔴 UNAVAILABLE";
}

/**
 * Developer screen text. Three states:
 * - non-owner: polite owner-only denial (no diagnostics, no toggle);
 * - owner, Standard: mode card + how to enable;
 * - owner, Developer: mode card + full health diagnostics.
 */
export function formatDeveloperText(opts: {
  enabled: boolean;
  owner: boolean;
  diagnostics?: Diagnostics;
}): string {
  if (!opts.owner) {
    return [
      `⚡ ZEUS TERMINAL`,
      `🛠️ DEVELOPER MODE`,
      DIVIDER,
      ``,
      `Developer Mode is owner-only.`,
      ``,
      `It shows bot health and diagnostics`,
      `for the bot owner.`,
      ``,
      `You are on Standard Mode —`,
      `everything else works the same.`,
    ].join("\n");
  }

  const lines = [
    `⚡ ZEUS TERMINAL`,
    `🛠️ DEVELOPER MODE — ${opts.enabled ? "ON" : "OFF"}`,
    DIVIDER,
    ``,
    `Mode: ${opts.enabled ? "Developer 🛠️" : "Standard"}`,
    `Owner-only screen. No secrets are shown here.`,
    ``,
  ];
  if (!opts.enabled) {
    lines.push(
      `Turn it on to see bot health:`,
      `providers, database, scanner cache,`,
      `paper engine and uptime.`,
      ``,
      `Tap the toggle button below.`,
    );
    return lines.join("\n");
  }

  const d = opts.diagnostics;
  lines.push(
    `📊 HEALTH`,
    ``,
    `App: Zeus Terminal v${APP_VERSION}`,
    `    ${APP_PHASE}`,
    `Uptime: ${d?.uptime ?? "—"}`,
    ``,
    `Paper Trading: 🟢 ON`,
    `Live Trading:  ${d?.liveTradingEnabled ? "🟢 ON" : "🔴 OFF — DISABLED"}`,
    ``,
    `DexScreener: ${d ? `${statusIcon(d.dexscreener.status)} — ${d.dexscreener.detail}` : "—"}`,
    `Solana RPC:  ${d ? `${statusIcon(d.rpc.status)} — ${d.rpc.detail}` : "—"}`,
    `Database:    ${d ? `${statusIcon(d.database.status)} — ${d.database.detail}` : "—"}`,
    `Scanner cache: ${d ? `${d.scannerCache.entries} entr${d.scannerCache.entries === 1 ? "y" : "ies"}${d.scannerCache.kinds.length > 0 ? ` (${d.scannerCache.kinds.join(", ")})` : ""}` : "—"}`,
    `Paper engine: ${d ? `${statusIcon(d.paperEngine.status)} — ${d.paperEngine.detail}` : "—"}`,
    ``,
    `Diagnostics only — nothing here trades,`,
    `and no token, key or DB content is shown.`,
  );
  return lines.join("\n");
}
