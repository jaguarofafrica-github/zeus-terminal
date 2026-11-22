/**
 * Wallet Tracking service — Phase 5 (tracking ONLY).
 * No trade execution path exists anywhere in this file: watching a wallet
 * can only read its on-chain activity and report it. Copy trading is a
 * separate future feature with its own permissions — explicitly out of scope.
 *
 * Provider is the PUBLIC Solana RPC (user decision, 2026-11-21, no Helius
 * key): one wallet at a time, every 5 minutes, at most 10 signatures and
 * 5 transaction fetches per wallet per poll. Polling is NOT real-time —
 * a buy can be minutes old by the time Zeus reports it, and the UI says so.
 */
import type { ZeusDatabase } from "../db/index.js";
import { PaperTradingEngine } from "../trading/paperEngine.js";
import { isOwner } from "../developer/index.js";
import type { MarketDataProvider } from "../providers/dexscreener.js";
import type { WalletActivity, WalletActivityProvider } from "../providers/wallets.js";
import { isValidSolanaAddress } from "../providers/wallets.js";
import { logger } from "../utils/logger.js";
import {
  DIVIDER,
  fmtPrice,
  fmtQty,
  fmtSolWithUsd,
  fmtUsdExact,
  fmtUsdWithSol,
  shortMint,
} from "../utils/format.js";

/** Public RPC is rate-limited with no SLA — small cap, slow poll. */
export const MAX_TRACKED_WALLETS = 10;
export const POLL_INTERVAL_MS = 5 * 60_000;
export const WALLET_POLL_DELAY_MS = 500;

export interface TrackedWallet {
  id: number;
  user_id: number;
  address: string;
  label: string | null;
  notify_on: number;
  last_seen_signature: string | null;
  created_at: string;
}

export interface WalletActivityRow {
  id: number;
  wallet_id: number;
  signature: string;
  token_mint: string | null;
  token_symbol: string | null;
  side: "buy" | "sell" | "UNKNOWN";
  amount: number | null;
  amount_sol: number | null;
  amount_usd: number | null;
  price_usd: number | null;
  slot: number | null;
  block_time: number | null;
  decoded: number;
  created_at: string;
}

export interface WalletStats {
  buys: number;
  sells: number;
  unknown: number;
  total: number;
}

export interface PollSummary {
  walletsChecked: number;
  newStored: number;
  notified: number;
}

export type WalletNotifyFn = (telegramId: string, text: string) => void | Promise<void>;

export interface WalletTrackingDeps {
  db: ZeusDatabase;
  provider: WalletActivityProvider;
  /** Optional — enriches activities with token symbol + USD price. */
  market?: MarketDataProvider | null;
  ownerTelegramId: string;
  /** Delay between wallets in a poll run (0 in tests). */
  pollDelayMs?: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class WalletTrackingService {
  private db: ZeusDatabase;
  private provider: WalletActivityProvider;
  private market: MarketDataProvider | null;
  private ownerTelegramId: string;
  private pollDelayMs: number;
  private engine: PaperTradingEngine;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(deps: WalletTrackingDeps) {
    this.db = deps.db;
    this.provider = deps.provider;
    this.market = deps.market ?? null;
    this.ownerTelegramId = deps.ownerTelegramId;
    this.pollDelayMs = deps.pollDelayMs ?? WALLET_POLL_DELAY_MS;
    this.engine = new PaperTradingEngine(deps.db);
  }

  private userIdFor(telegramId: string): number {
    return this.engine.ensureUser(telegramId);
  }

  private requireOwner(telegramId: string): void {
    if (!isOwner(telegramId, this.ownerTelegramId)) {
      throw new Error("Wallet Tracker is owner-only for now.");
    }
  }

  // --- Manage wallets -------------------------------------------------

  addWallet(telegramId: string, address: string, label?: string | null): TrackedWallet {
    this.requireOwner(telegramId);
    const clean = address.trim();
    if (!isValidSolanaAddress(clean)) {
      throw new Error("That is not a valid Solana wallet address. Paste a Base58 wallet address.");
    }
    const userId = this.userIdFor(telegramId);
    const count = (
      this.db.prepare("SELECT COUNT(*) AS n FROM tracked_wallets WHERE user_id = ?").get(userId) as { n: number }
    ).n;
    if (count >= MAX_TRACKED_WALLETS) {
      throw new Error(`Wallet limit reached (${MAX_TRACKED_WALLETS}). Remove one to add another.`);
    }
    const existing = this.db
      .prepare("SELECT id FROM tracked_wallets WHERE user_id = ? AND address = ?")
      .get(userId, clean) as { id: number } | undefined;
    if (existing) throw new Error("You already track this wallet.");
    const cleanLabel = label?.trim().slice(0, 32) || null;
    const info = this.db
      .prepare("INSERT INTO tracked_wallets (user_id, address, label) VALUES (?, ?, ?)")
      .run(userId, clean, cleanLabel);
    const row = this.db
      .prepare("SELECT * FROM tracked_wallets WHERE id = ?")
      .get(Number(info.lastInsertRowid)) as TrackedWallet;
    return row;
  }

  removeWallet(telegramId: string, walletId: number): boolean {
    this.requireOwner(telegramId);
    const userId = this.userIdFor(telegramId);
    const info = this.db
      .prepare("DELETE FROM tracked_wallets WHERE id = ? AND user_id = ?")
      .run(walletId, userId);
    return info.changes > 0;
  }

  setNotify(telegramId: string, walletId: number, on: boolean): TrackedWallet | null {
    this.requireOwner(telegramId);
    const userId = this.userIdFor(telegramId);
    this.db
      .prepare("UPDATE tracked_wallets SET notify_on = ? WHERE id = ? AND user_id = ?")
      .run(on ? 1 : 0, walletId, userId);
    return this.getWallet(telegramId, walletId);
  }

  getWallet(telegramId: string, walletId: number): TrackedWallet | null {
    const userId = this.userIdFor(telegramId);
    return (
      (this.db
        .prepare("SELECT * FROM tracked_wallets WHERE id = ? AND user_id = ?")
        .get(walletId, userId) as TrackedWallet | undefined) ?? null
    );
  }

  listWallets(telegramId: string): (TrackedWallet & { activity_count: number })[] {
    const userId = this.userIdFor(telegramId);
    return this.db
      .prepare(
        `SELECT w.*, COUNT(a.id) AS activity_count FROM tracked_wallets w
         LEFT JOIN wallet_activity a ON a.wallet_id = w.id
         WHERE w.user_id = ? GROUP BY w.id ORDER BY w.created_at ASC`,
      )
      .all(userId) as (TrackedWallet & { activity_count: number })[];
  }

  getWalletDetail(
    telegramId: string,
    walletId: number,
    limit = 10,
  ): { wallet: TrackedWallet; activities: WalletActivityRow[]; stats: WalletStats } | null {
    const wallet = this.getWallet(telegramId, walletId);
    if (!wallet) return null;
    const activities = this.db
      .prepare(
        "SELECT * FROM wallet_activity WHERE wallet_id = ? ORDER BY COALESCE(block_time, 0) DESC, id DESC LIMIT ?",
      )
      .all(walletId, limit) as WalletActivityRow[];
    const stats = this.statsFor(walletId);
    return { wallet, activities, stats };
  }

  private statsFor(walletId: number): WalletStats {
    const rows = this.db
      .prepare("SELECT side, COUNT(*) AS n FROM wallet_activity WHERE wallet_id = ? GROUP BY side")
      .all(walletId) as { side: string; n: number }[];
    const stats: WalletStats = { buys: 0, sells: 0, unknown: 0, total: 0 };
    for (const r of rows) {
      if (r.side === "buy") stats.buys = r.n;
      else if (r.side === "sell") stats.sells = r.n;
      else stats.unknown = r.n;
      stats.total += r.n;
    }
    return stats;
  }

  // --- Poll loop ------------------------------------------------------

  /**
   * One poll pass over every tracked wallet, one wallet at a time.
   * New signatures are stored (INSERT OR IGNORE dedupes by signature);
   * the cursor advances only over signatures actually processed, so a
   * poll cut short by the fetch cap resumes where it left off.
   * First poll for a wallet baselines silently (no notifications for
   * activity that predates tracking). Notifications fire only for
   * decoded buys/sells, only when notify_on is set.
   */
  async pollOnce(onNotify?: WalletNotifyFn): Promise<PollSummary> {
    const wallets = this.db
      .prepare(
        `SELECT w.*, u.telegram_id AS telegram_id FROM tracked_wallets w
         JOIN users u ON u.id = w.user_id ORDER BY w.id ASC`,
      )
      .all() as (TrackedWallet & { telegram_id: string })[];
    const summary: PollSummary = { walletsChecked: 0, newStored: 0, notified: 0 };
    const priceCache = new Map<string, { symbol: string | null; priceUsd: number | null }>();
    // Live SOL rate once per poll run, for the dual-currency notification.
    let solLive: number | null = null;
    try {
      const live = await this.market?.getSolPriceUsd();
      solLive = live && live > 0 ? live : null;
    } catch {
      solLive = null;
    }
    for (const wallet of wallets) {
      try {
        summary.walletsChecked += 1;
        const seenRows = this.db
          .prepare("SELECT signature FROM wallet_activity WHERE wallet_id = ? ORDER BY id DESC LIMIT 100")
          .all(wallet.id) as { signature: string }[];
        const seen = new Set(seenRows.map((r) => r.signature));
        const hadCursor = wallet.last_seen_signature !== null;
        const activities = await this.provider.fetchNewActivities(wallet.address, seen);
        for (const act of activities) {
          const enriched = await this.enrich(act, priceCache);
          const info = this.db
            .prepare(
              `INSERT OR IGNORE INTO wallet_activity
               (wallet_id, signature, token_mint, token_symbol, side, amount, amount_sol, amount_usd, price_usd, slot, block_time, decoded)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              wallet.id,
              enriched.signature,
              enriched.tokenMint,
              enriched.tokenSymbol,
              enriched.side,
              enriched.amount,
              enriched.amountSol,
              enriched.amountUsd,
              enriched.priceUsd,
              enriched.slot,
              enriched.blockTime,
              enriched.decoded ? 1 : 0,
            );
          if (info.changes > 0) {
            summary.newStored += 1;
            this.db
              .prepare("UPDATE tracked_wallets SET last_seen_signature = ? WHERE id = ?")
              .run(enriched.signature, wallet.id);
            if (hadCursor && wallet.notify_on === 1 && enriched.decoded && onNotify) {
              const text = formatWalletActivityNotification(wallet, enriched, solLive);
              await onNotify(wallet.telegram_id, text);
              summary.notified += 1;
            }
          }
        }
      } catch (err) {
        // One wallet failing (e.g. RPC rate limit) must not stop the rest.
        logger.warn({ err, walletId: wallet.id }, "Wallet poll failed for one wallet");
      }
      if (this.pollDelayMs > 0) await sleep(this.pollDelayMs);
    }
    return summary;
  }

  /** Price/symbol enrichment for a decoded activity. Best-effort: any
   * failure leaves amount_usd/price_usd null (shown as UNKNOWN). */
  private async enrich(
    act: WalletActivity,
    cache: Map<string, { symbol: string | null; priceUsd: number | null }>,
  ): Promise<WalletActivity & { amountUsd: number | null }> {
    if (!act.decoded || !act.tokenMint) return { ...act, amountUsd: null };
    let hit = cache.get(act.tokenMint);
    if (!hit) {
      hit = { symbol: null, priceUsd: null };
      if (this.market) {
        try {
          const pair = await this.market.getPairByMint(act.tokenMint);
          if (pair) hit = { symbol: pair.symbol, priceUsd: pair.priceUsd > 0 ? pair.priceUsd : null };
        } catch {
          // leave unknown
        }
      }
      cache.set(act.tokenMint, hit);
    }
    return {
      ...act,
      tokenSymbol: hit.symbol,
      priceUsd: hit.priceUsd,
      amountUsd: hit.priceUsd !== null && act.amount !== null ? act.amount * hit.priceUsd : null,
    };
  }

  startPolling(onNotify: WalletNotifyFn, intervalMs: number = POLL_INTERVAL_MS): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.pollOnce(onNotify).catch((err) =>
        logger.error({ err }, "Wallet poll run failed"),
      );
    }, intervalMs);
    this.timer.unref?.();
    logger.info({ intervalMs }, "Wallet tracking poll started");
  }

  stopPolling(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

// --- Formatting (Trojan/Maestro/Photon card style) -----------------------

export function walletDisplayName(w: TrackedWallet): string {
  return w.label ?? shortMint(w.address);
}

function fmtTime(blockTime: number | null): string {
  if (!blockTime) return "—";
  const d = new Date(blockTime * 1000);
  return `${d.toISOString().slice(0, 10)} ${d.toISOString().slice(11, 16)} UTC`;
}

function sideLabel(side: string): string {
  if (side === "buy") return "🟢 BUY";
  if (side === "sell") return "🔴 SELL";
  return "⚪ UNKNOWN";
}

export function formatActivityLine(
  a: WalletActivityRow,
  solPriceUsd: number | null,
): string {
  const token = a.token_symbol ?? (a.token_mint ? shortMint(a.token_mint) : "—");
  if (a.side === "UNKNOWN" || !a.decoded) {
    return `${sideLabel(a.side)}  ${token}\nSig: ${shortMint(a.signature)}  •  ${fmtTime(a.block_time)}\nCould not decode this transaction — side and amount are UNKNOWN, not guessed.`;
  }
  const value =
    a.amount_usd !== null
      ? fmtUsdWithSol(a.amount_usd, solPriceUsd)
      : a.amount_sol !== null
        ? fmtSolWithUsd(a.amount_sol, solPriceUsd)
        : "—";
  const qty = a.amount !== null ? `${fmtQty(a.amount)} ${token}` : token;
  return `${sideLabel(a.side)}  ${qty}\nValue: ${value}${a.amount_sol !== null ? `\nSOL moved: ${fmtSolWithUsd(a.amount_sol, solPriceUsd)}` : ""}\n${fmtTime(a.block_time)}  •  Sig: ${shortMint(a.signature)}`;
}

export function formatWalletListText(
  wallets: (TrackedWallet & { activity_count: number })[],
): string {
  const lines = [
    `⚡ ZEUS TERMINAL`,
    `👛 WALLET TRACKER  —  Tracking only`,
    DIVIDER,
    ``,
    `Polling every 5 min — not real-time.`,
    `A buy can be minutes old by the time Zeus reports it.`,
    `Tracking never trades. No auto-trading, no copy trading.`,
    ``,
  ];
  if (wallets.length === 0) {
    lines.push(
      `No wallets tracked yet.`,
      ``,
      `Tap ➕ Add wallet and paste a Solana wallet address.`,
      `Max ${MAX_TRACKED_WALLETS} wallets.`,
    );
  } else {
    for (const w of wallets) {
      lines.push(
        `${w.notify_on ? "🔔" : "🔕"}  ${walletDisplayName(w)}`,
        ``,
        `Addr: ${shortMint(w.address)}`,
        `Activity: ${w.activity_count} txns`,
        ``,
        DIVIDER,
        ``,
      );
    }
    lines.push(`Tap a wallet below to see its activity.`);
  }
  return lines.join("\n");
}

export function formatWalletDetailText(
  detail: { wallet: TrackedWallet; activities: WalletActivityRow[]; stats: WalletStats },
  solPriceUsd: number | null,
): string {
  const { wallet, activities, stats } = detail;
  const lines = [
    `⚡ ZEUS TERMINAL`,
    `👛 ${walletDisplayName(wallet)}`,
    DIVIDER,
    ``,
    `Address: ${wallet.address}`,
    `Alerts: ${wallet.notify_on ? "🔔 ON" : "🔕 OFF"}`,
    ``,
    `Buys: ${stats.buys}  •  Sells: ${stats.sells}  •  UNKNOWN: ${stats.unknown}`,
    `Total tracked: ${stats.total} txns`,
    ``,
    `Activity counts only — no "smart wallet" verdict.`,
    `A wallet's activity says what it did, not why.`,
    ``,
  ];
  if (activities.length === 0) {
    lines.push(`No activity seen yet.`, ``, `Next poll runs within 5 minutes.`);
  } else {
    for (const a of activities) {
      lines.push(formatActivityLine(a, solPriceUsd), ``, DIVIDER, ``);
    }
  }
  lines.push(`Polling every 5 min — not real-time. Tracking only.`);
  return lines.join("\n");
}

/** Telegram alert for one new buy/sell. `solPriceUsd` is the live SOL rate
 * when available; the converted side renders UNKNOWN when it is missing. */
export function formatWalletActivityNotification(
  wallet: TrackedWallet,
  a: WalletActivity & { amountUsd: number | null },
  solPriceUsd: number | null,
): string {
  const token = a.tokenSymbol ?? (a.tokenMint ? shortMint(a.tokenMint) : "—");
  const value =
    a.amountUsd !== null
      ? fmtUsdWithSol(a.amountUsd, solPriceUsd)
      : a.amountSol !== null
        ? fmtSolWithUsd(a.amountSol, solPriceUsd)
        : "UNKNOWN";
  const lines = [
    `⚡ ZEUS TERMINAL`,
    `👛 WALLET ACTIVITY`,
    DIVIDER,
    ``,
    `${walletDisplayName(wallet)}  ${sideLabel(a.side)}`,
    ``,
    a.amount !== null ? `${fmtQty(a.amount)} ${token}` : token,
    `Value: ${value}`,
    a.priceUsd !== null ? `Price: ${fmtPrice(a.priceUsd)}` : `Price: UNKNOWN`,
    `${fmtTime(a.blockTime)}`,
    ``,
    `Sig: ${shortMint(a.signature)}`,
    ``,
    `Tracking only — Zeus did not trade.`,
    `Polling every 5 min — not real-time.`,
  ];
  return lines.join("\n");
}
