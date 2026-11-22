/**
 * Research service — TTF / Phanes / Rick features, paper-safe.
 *
 * All three bots are RESEARCH bots: they scan and report, they never
 * trade. So Zeus takes their research features only:
 *  - Rick /ds — multi-token search by name / symbol / address.
 *  - Rick /f — favorites, with live prices.
 *  - Rick /last /hot — recent scans from scan_history.
 *  - Rick /old /new /pvp — same-ticker lookalikes, oldest first.
 *  - Rick /ga — ATH board from the user's own first-seen prices.
 *  - TTF + Phanes — token price alerts (fire-once) + new-ATH alerts.
 *  - TTF — read-only wallet portfolio view (Solana RPC, no keys).
 *  - Phanes / Rick — deeper holder/deployer detail where the data
 *    exists (rendered in the preview, UNKNOWN otherwise).
 *
 * No live trading, no real wallets, no private keys. Alerts only notify
 * — nothing is ever bought or sold by an alert.
 */
import type { ZeusDatabase } from "../db/index.js";
import type { PairInfo, TokenDiscoveryProvider } from "../providers/dexscreener.js";
import type { WalletPortfolioProvider } from "../providers/rpc.js";
import { isValidSolanaAddress } from "../providers/wallets.js";
import type { PaperTradingEngine } from "../trading/paperEngine.js";
import { chainLabel } from "../scanner/filters.js";
import {
  DIVIDER,
  fmtAge,
  fmtChange,
  fmtPrice,
  fmtQty,
  fmtSolAmount,
  fmtSolWithUsd,
  fmtUsdExact,
  fmtUsdShort,
  fmtUsdWithSol,
  shortMint,
  usdToSol,
} from "../utils/format.js";
import { logger } from "../utils/logger.js";

export const ALERT_CHECK_INTERVAL_MS = 60_000;

export type AlertKind = "price_above" | "price_below" | "pct_move" | "ath";
export type AthTimeframe = "24h" | "7d" | "all";

export interface FavoriteRow {
  id: number;
  chainId: string;
  mintAddress: string;
  symbol: string | null;
  name: string | null;
  addedAt: string;
}

export interface FavoriteWithPrice extends FavoriteRow {
  priceUsd: number | null;
  changeH24: number | null;
}

export interface FirstSeenRow {
  chainId: string;
  mintAddress: string;
  symbol: string | null;
  firstSeenFdvUsd: number | null;
  firstSeenPriceUsd: number | null;
  firstSeenAt: string;
  athFdvUsd: number | null;
  athPriceUsd: number | null;
  athAt: string | null;
}

export interface AthBoardRow extends FirstSeenRow {
  /** ATH FDV ÷ first-seen FDV. Null when either FDV is missing. */
  gainX: number | null;
}

export interface RecentScanRow {
  id: number;
  chainId: string;
  mintAddress: string;
  symbol: string | null;
  priceUsd: number | null;
  scannedAt: string;
}

export interface TokenAlertRow {
  id: number;
  chainId: string;
  mintAddress: string;
  symbol: string | null;
  kind: AlertKind;
  targetPriceUsd: number | null;
  basePriceUsd: number | null;
  pct: number | null;
  status: "active" | "fired" | "cancelled";
  createdAt: string;
  firedAt: string | null;
  firedPriceUsd: number | null;
}

export interface WalletHolding {
  mint: string;
  symbol: string;
  amountUi: number;
  priceUsd: number | null;
  valueUsd: number | null;
}

export interface WalletPortfolio {
  address: string;
  solBalance: number | null;
  holdings: WalletHolding[];
  /** Token accounts found with a balance (before the top-10 cut). */
  totalHoldings: number;
  totalUsd: number | null;
  /** Live-only SOL rate; null → the SOL side is UNKNOWN. */
  solPriceUsd: number | null;
  fetchedAt: string;
}

export type AlertNotifyFn = (telegramId: string, text: string) => void | Promise<void>;

export interface ResearchServiceDeps {
  db: ZeusDatabase;
  market: TokenDiscoveryProvider;
  engine: PaperTradingEngine;
  /** Null → wallet portfolio view is unavailable (plain message). */
  rpc?: WalletPortfolioProvider | null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function alertKindLabel(kind: AlertKind): string {
  switch (kind) {
    case "price_above":
      return "Price rises to target";
    case "price_below":
      return "Price falls to target";
    case "pct_move":
      return "Price moves ±%";
    case "ath":
      return "New all-time high";
  }
}

export function alertTargetLabel(a: TokenAlertRow): string {
  switch (a.kind) {
    case "price_above":
      return `≥ ${fmtPrice(a.targetPriceUsd)}`;
    case "price_below":
      return `≤ ${fmtPrice(a.targetPriceUsd)}`;
    case "pct_move":
      return `±${a.pct ?? "?"}% from ${fmtPrice(a.basePriceUsd)}`;
    case "ath":
      return `above the ATH seen so far${a.basePriceUsd !== null ? ` (now ${fmtPrice(a.basePriceUsd)})` : ""}`;
  }
}

export class ResearchService {
  private db: ZeusDatabase;
  private market: TokenDiscoveryProvider;
  private engine: PaperTradingEngine;
  private rpc: WalletPortfolioProvider | null;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(deps: ResearchServiceDeps) {
    this.db = deps.db;
    this.market = deps.market;
    this.engine = deps.engine;
    this.rpc = deps.rpc ?? null;
  }

  // --- Multi-token search (Rick /ds) -----------------------------------

  /** Search DexScreener by name, symbol or address. Up to 10 pairs,
   * best liquidity first. Throws a plain message on empty query or
   * when the provider cannot search. */
  async searchTokens(query: string): Promise<PairInfo[]> {
    const q = query.trim();
    if (!q) throw new Error("Type a name, symbol or address to search.");
    if (!this.market.searchPairs) {
      throw new Error("Token search is not available right now — try again later.");
    }
    let results: PairInfo[];
    try {
      results = await this.market.searchPairs(q);
    } catch {
      throw new Error("Token search failed — DexScreener did not answer. Try again in a minute.");
    }
    return results;
  }

  /** Same-ticker lookalikes (Rick /old /new /pvp): other tokens sharing
   * the ticker, oldest first. The oldest is the likely original; newer
   * ones are possible copycats — a hint, never a certainty. */
  async sameTicker(symbol: string, excludeChain: string, excludeMint: string): Promise<PairInfo[]> {
    const q = symbol.trim();
    if (!q) return [];
    const results = await this.searchTokens(q);
    const wanted = q.toUpperCase();
    return results
      .filter(
        (p) =>
          p.symbol.toUpperCase() === wanted &&
          !(p.chainId === excludeChain && p.mintAddress.toLowerCase() === excludeMint.toLowerCase()),
      )
      .sort((a, b) => {
        const at = a.pairCreatedAt ?? Number.POSITIVE_INFINITY;
        const bt = b.pairCreatedAt ?? Number.POSITIVE_INFINITY;
        return at - bt;
      });
  }

  // --- Favorites (Rick /f) ----------------------------------------------

  addFavorite(
    telegramId: string,
    chainId: string,
    mintAddress: string,
    symbol?: string | null,
    name?: string | null,
  ): FavoriteRow {
    const userId = this.engine.ensureUser(telegramId);
    this.db
      .prepare(
        `INSERT INTO favorites (user_id, chain_id, mint_address, symbol, name, added_at)
         VALUES (?, ?, ?, ?, ?, datetime('now'))
         ON CONFLICT(user_id, chain_id, mint_address) DO UPDATE SET
           symbol = excluded.symbol, name = excluded.name`,
      )
      .run(userId, chainId, mintAddress, symbol ?? null, name ?? null);
    const row = this.db
      .prepare(
        `SELECT id, chain_id AS chainId, mint_address AS mintAddress, symbol, name, added_at AS addedAt
         FROM favorites WHERE user_id = ? AND chain_id = ? AND mint_address = ?`,
      )
      .get(userId, chainId, mintAddress) as FavoriteRow;
    return row;
  }

  removeFavorite(telegramId: string, chainId: string, mintAddress: string): boolean {
    const userId = this.engine.ensureUser(telegramId);
    const info = this.db
      .prepare(`DELETE FROM favorites WHERE user_id = ? AND chain_id = ? AND mint_address = ?`)
      .run(userId, chainId, mintAddress);
    return info.changes > 0;
  }

  /** Toggle — returns true when the token is now a favorite. */
  toggleFavorite(
    telegramId: string,
    chainId: string,
    mintAddress: string,
    symbol?: string | null,
    name?: string | null,
  ): boolean {
    if (this.isFavorite(telegramId, chainId, mintAddress)) {
      this.removeFavorite(telegramId, chainId, mintAddress);
      return false;
    }
    this.addFavorite(telegramId, chainId, mintAddress, symbol, name);
    return true;
  }

  isFavorite(telegramId: string, chainId: string, mintAddress: string): boolean {
    const userId = this.engine.ensureUser(telegramId);
    const row = this.db
      .prepare(`SELECT 1 AS one FROM favorites WHERE user_id = ? AND chain_id = ? AND mint_address = ?`)
      .get(userId, chainId, mintAddress) as { one: number } | undefined;
    return Boolean(row);
  }

  listFavorites(telegramId: string): FavoriteRow[] {
    const userId = this.engine.ensureUser(telegramId);
    const rows = this.db
      .prepare(
        `SELECT id, chain_id AS chainId, mint_address AS mintAddress, symbol, name, added_at AS addedAt
         FROM favorites WHERE user_id = ? ORDER BY added_at DESC, id DESC`,
      )
      .all(userId) as FavoriteRow[];
    return rows;
  }

  removeFavoriteById(telegramId: string, id: number): boolean {
    const userId = this.engine.ensureUser(telegramId);
    const info = this.db
      .prepare(`DELETE FROM favorites WHERE user_id = ? AND id = ?`)
      .run(userId, id);
    return info.changes > 0;
  }

  /** Favorites with live prices (parallel fetch, provider cache applies).
   * A price that cannot be fetched stays null (shown as —). */
  async listFavoritesWithPrices(telegramId: string): Promise<FavoriteWithPrice[]> {
    const favs = this.listFavorites(telegramId);
    const settled = await Promise.allSettled(
      favs.map(async (f) => {
        try {
          const pair = this.market.getPairByMintOnChain
            ? await this.market.getPairByMintOnChain(f.chainId, f.mintAddress)
            : f.chainId === "solana"
              ? await this.market.getPairByMint(f.mintAddress)
              : null;
          return {
            priceUsd: pair && pair.priceUsd > 0 ? pair.priceUsd : null,
            changeH24: pair?.priceChangeH24 ?? null,
          };
        } catch {
          return { priceUsd: null, changeH24: null };
        }
      }),
    );
    return favs.map((f, i) => ({
      ...f,
      priceUsd: settled[i]?.status === "fulfilled" ? settled[i].value.priceUsd : null,
      changeH24: settled[i]?.status === "fulfilled" ? settled[i].value.changeH24 : null,
    }));
  }

  // --- First-seen / ATH (Rick /ga) ---------------------------------------

  /** Record that this user saw a token at this FDV/price. First sighting
   * stores the baseline; later sightings only raise the ATH. */
  recordSeen(
    telegramId: string,
    chainId: string,
    mintAddress: string,
    symbol: string | null,
    fdvUsd: number | null,
    priceUsd: number | null,
  ): void {
    const userId = this.engine.ensureUser(telegramId);
    const existing = this.db
      .prepare(
        `SELECT first_seen_fdv_usd AS firstFdv, ath_fdv_usd AS athFdv, ath_price_usd AS athPrice
         FROM token_first_seen WHERE user_id = ? AND chain_id = ? AND mint_address = ?`,
      )
      .get(userId, chainId, mintAddress) as
      | { firstFdv: number | null; athFdv: number | null; athPrice: number | null }
      | undefined;
    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO token_first_seen
           (user_id, chain_id, mint_address, symbol, first_seen_fdv_usd, first_seen_price_usd,
            first_seen_at, ath_fdv_usd, ath_price_usd, ath_at)
           VALUES (?, ?, ?, ?, ?, ?, datetime('now'), ?, ?, datetime('now'))`,
        )
        .run(userId, chainId, mintAddress, symbol ?? null, fdvUsd, priceUsd, fdvUsd, priceUsd);
      return;
    }
    const newAthFdv =
      fdvUsd !== null && fdvUsd > 0 && (existing.athFdv === null || fdvUsd > existing.athFdv)
        ? fdvUsd
        : existing.athFdv;
    const newAthPrice =
      priceUsd !== null && priceUsd > 0 && (existing.athPrice === null || priceUsd > existing.athPrice)
        ? priceUsd
        : existing.athPrice;
    if (newAthFdv !== existing.athFdv || newAthPrice !== existing.athPrice) {
      this.db
        .prepare(
          `UPDATE token_first_seen SET ath_fdv_usd = ?, ath_price_usd = ?, ath_at = datetime('now')
           WHERE user_id = ? AND chain_id = ? AND mint_address = ?`,
        )
        .run(newAthFdv, newAthPrice, userId, chainId, mintAddress);
    }
  }

  /** ATH board: the user's scanned tokens ranked by gain from first-seen
   * FDV to ATH FDV. Timeframe filters by when the token was FIRST seen
   * (24h / 7d / all). Only the user's own scan history — no group data. */
  athBoard(telegramId: string, timeframe: AthTimeframe = "all"): AthBoardRow[] {
    const userId = this.engine.ensureUser(telegramId);
    const since =
      timeframe === "24h"
        ? "datetime('now', '-1 day')"
        : timeframe === "7d"
          ? "datetime('now', '-7 days')"
          : null;
    const rows = this.db
      .prepare(
        `SELECT chain_id AS chainId, mint_address AS mintAddress, symbol,
                first_seen_fdv_usd AS firstSeenFdvUsd, first_seen_price_usd AS firstSeenPriceUsd,
                first_seen_at AS firstSeenAt, ath_fdv_usd AS athFdvUsd,
                ath_price_usd AS athPriceUsd, ath_at AS athAt
         FROM token_first_seen
         WHERE user_id = ? ${since ? `AND first_seen_at >= ${since}` : ""}
         ORDER BY first_seen_at DESC`,
      )
      .all(userId) as FirstSeenRow[];
    return rows
      .map((r) => ({
        ...r,
        gainX:
          r.firstSeenFdvUsd !== null &&
          r.firstSeenFdvUsd > 0 &&
          r.athFdvUsd !== null &&
          r.athFdvUsd > 0
            ? r.athFdvUsd / r.firstSeenFdvUsd
            : null,
      }))
      .sort((a, b) => (b.gainX ?? 0) - (a.gainX ?? 0))
      .slice(0, 10);
  }

  // --- Recent scans (Rick /last /hot) -------------------------------------

  /** Last scanned tokens from scan_history, newest first, one row per
   * token. scan_history is bot-wide (no user column), so this is the
   * bot's recent scans — labelled as such on screen. */
  recentScans(limit = 10): RecentScanRow[] {
    const rows = this.db
      .prepare(
        `SELECT id, COALESCE(chain_id, 'solana') AS chainId, mint_address AS mintAddress,
                symbol, price_usd AS priceUsd, scanned_at AS scannedAt
         FROM scan_history ORDER BY scanned_at DESC, id DESC LIMIT ?`,
      )
      .all(limit * 5) as RecentScanRow[];
    const seen = new Set<string>();
    const out: RecentScanRow[] = [];
    for (const r of rows) {
      const key = `${r.chainId}:${r.mintAddress}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(r);
      if (out.length >= limit) break;
    }
    return out;
  }

  /** One scan_history row by id (for the Recent scans tap-to-preview). */
  getRecentScanById(id: number): RecentScanRow | null {
    const row = this.db
      .prepare(
        `SELECT id, COALESCE(chain_id, 'solana') AS chainId, mint_address AS mintAddress,
                symbol, price_usd AS priceUsd, scanned_at AS scannedAt
         FROM scan_history WHERE id = ?`,
      )
      .get(id) as RecentScanRow | undefined;
    return row ?? null;
  }

  // --- Token alerts (TTF + Phanes) ----------------------------------------

  createAlert(
    telegramId: string,
    input: {
      chainId: string;
      mintAddress: string;
      symbol?: string | null;
      kind: AlertKind;
      targetPriceUsd?: number;
      basePriceUsd?: number;
      pct?: number;
    },
  ): TokenAlertRow {
    const userId = this.engine.ensureUser(telegramId);
    if (input.kind === "price_above" || input.kind === "price_below") {
      if (!input.targetPriceUsd || input.targetPriceUsd <= 0) {
        throw new Error("Set a target price greater than 0.");
      }
    }
    if (input.kind === "pct_move") {
      if (!input.pct || input.pct <= 0 || input.pct > 1000) {
        throw new Error("Set a move between 0% and 1000%.");
      }
      if (!input.basePriceUsd || input.basePriceUsd <= 0) {
        throw new Error("No current price to measure the move from — preview the token first.");
      }
    }
    if (input.kind === "ath" && (!input.basePriceUsd || input.basePriceUsd <= 0)) {
      throw new Error("No current price to compare the ATH against — preview the token first.");
    }
    const info = this.db
      .prepare(
        `INSERT INTO token_alerts
         (user_id, telegram_id, chain_id, mint_address, symbol, kind, target_price_usd, base_price_usd, pct, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', datetime('now'))`,
      )
      .run(
        userId,
        telegramId,
        input.chainId,
        input.mintAddress,
        input.symbol ?? null,
        input.kind,
        input.targetPriceUsd ?? null,
        input.basePriceUsd ?? null,
        input.pct ?? null,
      );
    const row = this.db
      .prepare(
        `SELECT id, chain_id AS chainId, mint_address AS mintAddress, symbol, kind,
                target_price_usd AS targetPriceUsd, base_price_usd AS basePriceUsd, pct,
                status, created_at AS createdAt, fired_at AS firedAt, fired_price_usd AS firedPriceUsd
         FROM token_alerts WHERE id = ?`,
      )
      .get(Number(info.lastInsertRowid)) as TokenAlertRow;
    return row;
  }

  listAlerts(telegramId: string): TokenAlertRow[] {
    const userId = this.engine.ensureUser(telegramId);
    const rows = this.db
      .prepare(
        `SELECT id, chain_id AS chainId, mint_address AS mintAddress, symbol, kind,
                target_price_usd AS targetPriceUsd, base_price_usd AS basePriceUsd, pct,
                status, created_at AS createdAt, fired_at AS firedAt, fired_price_usd AS firedPriceUsd
         FROM token_alerts WHERE user_id = ?
         ORDER BY (status = 'active') DESC, created_at DESC, id DESC LIMIT 20`,
      )
      .all(userId) as TokenAlertRow[];
    return rows;
  }

  cancelAlert(telegramId: string, id: number): boolean {
    const userId = this.engine.ensureUser(telegramId);
    const info = this.db
      .prepare(`UPDATE token_alerts SET status = 'cancelled' WHERE user_id = ? AND id = ? AND status = 'active'`)
      .run(userId, id);
    return info.changes > 0;
  }

  private markFired(id: number, priceUsd: number): void {
    this.db
      .prepare(
        `UPDATE token_alerts SET status = 'fired', fired_at = datetime('now'), fired_price_usd = ? WHERE id = ?`,
      )
      .run(priceUsd, id);
  }

  private alertHit(a: TokenAlertRow, priceUsd: number, athPriceUsd: number | null): boolean {
    switch (a.kind) {
      case "price_above":
        return a.targetPriceUsd !== null && priceUsd >= a.targetPriceUsd;
      case "price_below":
        return a.targetPriceUsd !== null && priceUsd <= a.targetPriceUsd;
      case "pct_move":
        if (a.basePriceUsd === null || a.basePriceUsd <= 0 || a.pct === null) return false;
        return (Math.abs(priceUsd - a.basePriceUsd) / a.basePriceUsd) * 100 >= a.pct;
      case "ath": {
        const ath = athPriceUsd ?? a.basePriceUsd;
        return ath !== null && priceUsd > ath;
      }
    }
  }

  /** One alert-check pass over every ACTIVE alert. Fires at most once
   * per alert: the row is marked 'fired' BEFORE the notification goes
   * out. A price that cannot be fetched is skipped, never guessed. */
  async checkAlertsOnce(
    onNotify?: AlertNotifyFn,
  ): Promise<{ checked: number; fired: number; notified: number }> {
    const summary = { checked: 0, fired: 0, notified: 0 };
    const active = this.db
      .prepare(
        `SELECT id, telegram_id AS telegramId, chain_id AS chainId, mint_address AS mintAddress,
                symbol, kind, target_price_usd AS targetPriceUsd, base_price_usd AS basePriceUsd,
                pct, status, created_at AS createdAt, fired_at AS firedAt, fired_price_usd AS firedPriceUsd
         FROM token_alerts WHERE status = 'active' ORDER BY created_at ASC`,
      )
      .all() as (TokenAlertRow & { telegramId: string })[];
    // One price fetch per token, shared by every alert on it.
    const priceCache = new Map<string, { price: number | null; fdv: number | null }>();
    for (const a of active) {
      try {
        summary.checked += 1;
        const key = `${a.chainId}:${a.mintAddress}`;
        let entry = priceCache.get(key);
        if (entry === undefined) {
          entry = { price: null, fdv: null };
          try {
            const pair = this.market.getPairByMintOnChain
              ? await this.market.getPairByMintOnChain(a.chainId, a.mintAddress)
              : a.chainId === "solana"
                ? await this.market.getPairByMint(a.mintAddress)
                : null;
            if (pair && pair.priceUsd > 0) {
              entry = { price: pair.priceUsd, fdv: pair.fdvUsd > 0 ? pair.fdvUsd : null };
            }
          } catch {
            entry = { price: null, fdv: null };
          }
          priceCache.set(key, entry);
        }
        if (entry.price === null) continue; // no live price — skip, never guess
        // Read the ATH as it stood BEFORE this price arrives: the alert
        // must fire when the price BEATS the old ATH. Updating the ATH
        // record first would move the goalposts to the current price and
        // the alert could never fire.
        const userId = this.engine.ensureUser(a.telegramId);
        const firstSeen = this.db
          .prepare(
            `SELECT ath_price_usd AS athPrice FROM token_first_seen
             WHERE user_id = ? AND chain_id = ? AND mint_address = ?`,
          )
          .get(userId, a.chainId, a.mintAddress) as { athPrice: number | null } | undefined;
        // Now refresh the ATH record with the new price (used by the ATH
        // board and by future 'ath' alerts).
        this.recordSeen(a.telegramId, a.chainId, a.mintAddress, a.symbol, entry.fdv, entry.price);
        const alertRow: TokenAlertRow = {
          ...a,
          targetPriceUsd: a.targetPriceUsd,
          basePriceUsd: a.basePriceUsd,
          pct: a.pct,
        };
        if (!this.alertHit(alertRow, entry.price, firstSeen?.athPrice ?? null)) continue;
        // Mark fired FIRST (at-most-once), then notify.
        this.markFired(a.id, entry.price);
        summary.fired += 1;
        if (onNotify) {
          await onNotify(
            a.telegramId,
            formatAlertNotification({
              symbol: a.symbol ?? a.mintAddress.slice(0, 8),
              kind: a.kind,
              targetLabel: alertTargetLabel(alertRow),
              priceUsd: entry.price,
              basePriceUsd: a.basePriceUsd,
              pct: a.pct,
            }),
          );
          summary.notified += 1;
        }
      } catch (err) {
        logger.warn({ err, alertId: a.id }, "Token alert check failed for one alert");
      }
      await sleep(0);
    }
    return summary;
  }

  startChecking(onNotify: AlertNotifyFn, intervalMs: number = ALERT_CHECK_INTERVAL_MS): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.checkAlertsOnce(onNotify).catch((err) =>
        logger.error({ err }, "Token alert check run failed"),
      );
    }, intervalMs);
    this.timer.unref?.();
    logger.info({ intervalMs }, "Token alert checks started");
  }

  stopChecking(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  // --- Wallet portfolio view (TTF) ----------------------------------------

  /** Read-only view of a wallet's token holdings (Solana only).
   * No private keys, no signing, no importing — public chain data only.
   * Prices come from DexScreener; a token with no pair is listed at —. */
  async getWalletPortfolio(address: string): Promise<WalletPortfolio> {
    const addr = address.trim();
    if (!isValidSolanaAddress(addr)) {
      throw new Error("That doesn't look like a Solana wallet address. Paste a Base58 wallet address.");
    }
    if (!this.rpc) {
      throw new Error("Wallet portfolio needs the Solana RPC provider — not configured.");
    }
    const [accounts, solBalance, solPrice] = await Promise.all([
      this.rpc.getTokenAccountsByOwner(addr),
      this.rpc.getSolBalance(addr),
      (async () => {
        try {
          const p = await this.market.getSolPriceUsd();
          return p && p > 0 ? p : null;
        } catch {
          return null;
        }
      })(),
    ]);
    // Prices for the holdings in parallel (provider cache applies).
    const top = accounts.slice(0, 20);
    const settled = await Promise.allSettled(
      top.map(async (a) => {
        try {
          const pair = await this.market.getPairByMint(a.mint);
          return {
            symbol: pair?.symbol ?? shortMint(a.mint),
            priceUsd: pair && pair.priceUsd > 0 ? pair.priceUsd : null,
          };
        } catch {
          return { symbol: shortMint(a.mint), priceUsd: null };
        }
      }),
    );
    const holdings: WalletHolding[] = top.map((a, i) => {
      const price =
        settled[i]?.status === "fulfilled" ? settled[i].value.priceUsd : null;
      return {
        mint: a.mint,
        symbol:
          settled[i]?.status === "fulfilled" ? settled[i].value.symbol : shortMint(a.mint),
        amountUi: a.amountUi,
        priceUsd: price,
        valueUsd: price !== null ? a.amountUi * price : null,
      };
    });
    holdings.sort((x, y) => (y.valueUsd ?? -1) - (x.valueUsd ?? -1));
    const holdingsUsd = holdings.reduce((s, h) => s + (h.valueUsd ?? 0), 0);
    const solUsd =
      solBalance !== null && solPrice !== null ? solBalance * solPrice : null;
    const totalUsd =
      solUsd !== null || holdingsUsd > 0 ? (solUsd ?? 0) + holdingsUsd : null;
    return {
      address: addr,
      solBalance,
      holdings: holdings.slice(0, 10),
      totalHoldings: accounts.length,
      totalUsd,
      solPriceUsd: solPrice,
      fetchedAt: new Date().toISOString(),
    };
  }
}

// --- Formatting (Trojan/Maestro/Photon card style) -------------------------

export function formatResearchHubText(): string {
  return [
    `⚡ ZEUS TERMINAL`,
    `🔬 RESEARCH  —  TTF • Phanes • Rick`,
    DIVIDER,
    ``,
    `Research tools from the three bots, inside Zeus.`,
    `Research only — nothing here buys or sells.`,
    ``,
    `🔍 Search token — find several tokens by name,`,
    `   symbol or address (Rick /ds).`,
    `⭐ Favorites — tokens you starred, with live prices.`,
    `🕐 Recent scans — the bot's latest scanned tokens.`,
    `🏆 ATH Board — your scanned tokens ranked by gain`,
    `   from first-seen FDV to all-time high (Rick /ga).`,
    `🔔 Token alerts — price and new-ATH alerts, checked`,
    `   every 60 seconds. Fire once, then they stop.`,
    `👛 Wallet portfolio — read-only view of any Solana`,
    `   wallet's holdings. No private keys, ever.`,
  ].join("\n");
}

export function formatSearchResultsText(query: string, results: PairInfo[]): string {
  const lines = [
    `⚡ ZEUS TERMINAL`,
    `🔍 SEARCH  —  "${query}"`,
    DIVIDER,
    ``,
    results.length === 0
      ? `No tokens matched that search.`
      : `${results.length} match${results.length === 1 ? "" : "es"} — best liquidity first.`,
    ``,
  ];
  if (results.length === 0) {
    lines.push(
      `Try a full name, a ticker (e.g. DOGE), or a`,
      `token address. Search covers DexScreener pairs.`,
    );
  } else {
    for (const [i, p] of results.entries()) {
      lines.push(
        DIVIDER,
        ``,
        `${i + 1}.  ${p.symbol}  —  ${p.name}`,
        ``,
        `Price:     ${fmtPrice(p.priceUsd)}`,
        `FDV:       ${fmtUsdShort(p.fdvUsd)}`,
        `Liquidity: ${fmtUsdShort(p.liquidityUsd)}`,
        `24h Vol:   ${fmtUsdShort(p.volumeUsd24h)}`,
        `Age:       ${fmtAge(p.pairCreatedAt ? (Date.now() - p.pairCreatedAt) / 3_600_000 : null)}  •  ${p.dexId || "—"}  •  ${chainLabel(p.chainId)}`,
        ``,
        `Mint: ${shortMint(p.mintAddress)}`,
        ``,
      );
    }
    lines.push(`Tap a token below to preview it.`);
  }
  lines.push(``, DIVIDER, ``, `Search is read-only discovery — it never buys anything.`);
  return lines.join("\n");
}

export function formatSameTickerText(
  symbol: string,
  results: PairInfo[],
  selfChain: string,
): string {
  const lines = [
    `⚡ ZEUS TERMINAL`,
    `🔀 SAME TICKER  —  $${symbol}`,
    DIVIDER,
    ``,
    results.length === 0
      ? `No other token shares this ticker on DexScreener.`
      : `${results.length} other token${results.length === 1 ? "" : "s"} share this ticker — oldest first.`,
    ``,
    `The oldest is the LIKELY ORIGINAL. Newer ones`,
    `are POSSIBLE COPYCATS — a hint, never a certainty.`,
    `Check each one before you trust it.`,
    ``,
  ];
  for (const [i, p] of results.entries()) {
    lines.push(
      DIVIDER,
      ``,
      `${i + 1}.  ${p.symbol}  —  ${i === 0 ? "likely original ⭐" : "possible copycat"}`,
      ``,
      `Price:     ${fmtPrice(p.priceUsd)}`,
      `FDV:       ${fmtUsdShort(p.fdvUsd)}`,
      `Liquidity: ${fmtUsdShort(p.liquidityUsd)}`,
      `Age:       ${fmtAge(p.pairCreatedAt ? (Date.now() - p.pairCreatedAt) / 3_600_000 : null)}  •  ${p.dexId || "—"}  •  ${chainLabel(p.chainId)}`,
      ``,
      `Mint: ${shortMint(p.mintAddress)}`,
      ``,
    );
  }
  if (results.length > 0) {
    lines.push(`Tap a token below to preview it.`, ``);
  }
  lines.push(
    DIVIDER,
    ``,
    `You came from the ${chainLabel(selfChain)} $${symbol}. Same ticker`,
    `does not mean the same token — always check the mint.`,
  );
  return lines.join("\n");
}

export function formatFavoritesText(favs: FavoriteWithPrice[]): string {
  const lines = [
    `⚡ ZEUS TERMINAL`,
    `⭐ FAVORITES`,
    DIVIDER,
    ``,
  ];
  if (favs.length === 0) {
    lines.push(
      `No favorites yet.`,
      ``,
      `Open any token preview and tap ⭐ Favorite to`,
      `save it here. Prices refresh when you open`,
      `this screen or tap 🔄 Refresh.`,
    );
  } else {
    for (const f of favs) {
      lines.push(
        DIVIDER,
        ``,
        `${f.symbol ?? shortMint(f.mintAddress)}  —  ${f.name ?? ""}`.trim(),
        ``,
        `Price: ${f.priceUsd !== null ? fmtPrice(f.priceUsd) : "—"}  •  24h: ${fmtChange(f.changeH24)}`,
        `Chain: ${chainLabel(f.chainId)}  •  Added ${f.addedAt.slice(0, 10)}`,
        ``,
      );
    }
    lines.push(`Tap a favorite below to preview it.`);
  }
  return lines.join("\n");
}

export function formatRecentScansText(rows: RecentScanRow[]): string {
  const lines = [
    `⚡ ZEUS TERMINAL`,
    `🕐 RECENT SCANS`,
    DIVIDER,
    ``,
    `The bot's latest scanned tokens — newest first.`,
    `Tap one to preview it again.`,
    ``,
  ];
  if (rows.length === 0) {
    lines.push(`No scans yet. Run the Token Scanner first.`);
  } else {
    for (const r of rows) {
      lines.push(
        DIVIDER,
        ``,
        `${r.symbol ?? shortMint(r.mintAddress)}`,
        ``,
        `Price at scan: ${r.priceUsd !== null ? fmtPrice(r.priceUsd) : "—"}`,
        `Chain: ${chainLabel(r.chainId)}  •  ${r.scannedAt}`,
        ``,
      );
    }
  }
  return lines.join("\n");
}

export function formatAthBoardText(rows: AthBoardRow[], timeframe: AthTimeframe): string {
  const label = timeframe === "24h" ? "Past 24 hours" : timeframe === "7d" ? "Past 7 days" : "All time";
  const lines = [
    `⚡ ZEUS TERMINAL`,
    `🏆 ATH BOARD  —  ${label}`,
    DIVIDER,
    ``,
    `Your scanned tokens, ranked by gain from the`,
    `FDV Zeus first saw to their all-time high.`,
    `Your own scans only — no group data exists.`,
    ``,
  ];
  const ranked = rows.filter((r) => r.gainX !== null);
  if (ranked.length === 0) {
    lines.push(
      `Nothing to rank yet.`,
      ``,
      `Scan or preview tokens first — Zeus records the`,
      `FDV it first sees, then tracks the ATH after.`,
    );
  } else {
    const avg = ranked.reduce((s, r) => s + (r.gainX ?? 0), 0) / ranked.length;
    lines.push(`Tokens ranked: ${ranked.length}  •  Avg gain: ${avg.toFixed(1)}×`, ``);
    for (const [i, r] of ranked.entries()) {
      lines.push(
        DIVIDER,
        ``,
        `${i + 1}.  ${r.symbol ?? shortMint(r.mintAddress)}  —  ${r.gainX !== null ? `${r.gainX.toFixed(1)}×` : "—"}`,
        ``,
        `First seen FDV: ${fmtUsdShort(r.firstSeenFdvUsd)}`,
        `ATH FDV:       ${fmtUsdShort(r.athFdvUsd)}`,
        `Chain: ${chainLabel(r.chainId)}  •  First seen ${r.firstSeenAt.slice(0, 10)}`,
        ``,
      );
    }
  }
  lines.push(DIVIDER, ``, `ATH = the highest FDV seen since your first scan.`);
  return lines.join("\n");
}

export function formatAlertsText(alerts: TokenAlertRow[]): string {
  const lines = [
    `⚡ ZEUS TERMINAL`,
    `🔔 TOKEN ALERTS`,
    DIVIDER,
    ``,
    `Checked every 60 seconds on the live price.`,
    `An alert fires ONCE, then stops — it never`,
    `buys or sells anything.`,
    ``,
  ];
  if (alerts.length === 0) {
    lines.push(
      `No alerts yet.`,
      ``,
      `Open any token preview and tap 🔔 Set alert to`,
      `watch a price, a % move, or a new all-time high.`,
    );
  } else {
    for (const a of alerts) {
      const status =
        a.status === "active" ? "🟢 Active" : a.status === "fired" ? "✅ Fired" : "❌ Cancelled";
      lines.push(
        DIVIDER,
        ``,
        `${a.symbol ?? shortMint(a.mintAddress)}  —  ${status}`,
        ``,
        `${alertKindLabel(a.kind)}: ${alertTargetLabel(a)}`,
        a.status === "fired"
          ? `Fired at ${fmtPrice(a.firedPriceUsd)}${a.firedAt ? `  •  ${a.firedAt}` : ""}`
          : `Created ${a.createdAt.slice(0, 16)}`,
        `Chain: ${chainLabel(a.chainId)}`,
        ``,
      );
    }
  }
  return lines.join("\n");
}

export function formatAlertSetupText(
  symbol: string,
  priceUsd: number | null,
): string {
  return [
    `⚡ ZEUS TERMINAL`,
    `🔔 SET ALERT  —  ${symbol}`,
    DIVIDER,
    ``,
    `Current price: ${priceUsd !== null ? fmtPrice(priceUsd) : "—"}`,
    ``,
    `Pick an alert — it fires once and notifies you`,
    `in Telegram. Alerts never buy or sell.`,
    ``,
    `+20% / −20% use the current price as the base.`,
    `For a custom target price, type the price in`,
    `USD after tapping "Price above" / "Price below".`,
    ``,
    `New ATH fires when the price beats the highest`,
    `price Zeus has seen for this token.`,
  ].join("\n");
}

export function formatWalletPortfolioText(p: WalletPortfolio): string {
  const rate = p.solPriceUsd;
  const lines = [
    `⚡ ZEUS TERMINAL`,
    `👛 WALLET PORTFOLIO  —  read-only`,
    DIVIDER,
    ``,
    `Wallet: ${shortMint(p.address)}`,
    ``,
    `SOL: ${p.solBalance !== null ? fmtSolWithUsd(p.solBalance, rate) : "UNKNOWN"}`,
    ``,
    `Token accounts: ${p.totalHoldings}${p.holdings.length < p.totalHoldings ? `  (showing top ${p.holdings.length} by value)` : ""}`,
    ``,
  ];
  if (p.holdings.length === 0) {
    lines.push(`No token holdings with a balance.`, ``, `This wallet may hold only SOL, or nothing.`);
  } else {
    for (const h of p.holdings) {
      lines.push(
        DIVIDER,
        ``,
        `${h.symbol}`,
        ``,
        `Amount: ${fmtQty(h.amountUi)}`,
        `Price:  ${h.priceUsd !== null ? fmtPrice(h.priceUsd) : "— (no pair found)"}`,
        `Value:  ${h.valueUsd !== null ? fmtUsdWithSol(h.valueUsd, rate) : "—"}`,
        ``,
      );
    }
  }
  lines.push(
    DIVIDER,
    ``,
    p.totalUsd !== null
      ? `Total value: ${fmtUsdWithSol(p.totalUsd, rate)}`
      : `Total value: UNKNOWN — prices unavailable`,
    ``,
    `Read-only view from public chain data. No private`,
    `keys were used or asked for. Prices from DexScreener.`,
  );
  return lines.join("\n");
}

export interface AlertNotificationData {
  symbol: string;
  kind: AlertKind;
  targetLabel: string;
  priceUsd: number;
  basePriceUsd: number | null;
  pct: number | null;
}

/** Telegram notification when a token alert fires (once). */
export function formatAlertNotification(d: AlertNotificationData): string {
  const move =
    d.kind === "pct_move" && d.basePriceUsd !== null && d.basePriceUsd > 0
      ? `${(((d.priceUsd - d.basePriceUsd) / d.basePriceUsd) * 100).toFixed(1)}% from ${fmtPrice(d.basePriceUsd)}`
      : null;
  return [
    `⚡ ZEUS TERMINAL`,
    `🔔 TOKEN ALERT  —  ${d.symbol}`,
    DIVIDER,
    ``,
    `${alertKindLabel(d.kind)}: ${d.targetLabel}`,
    `Price now: ${fmtPrice(d.priceUsd)}`,
    ...(move ? [move] : []),
    ``,
    `This alert fired once and is now stopped.`,
    `Set a new one from the token preview if you`,
    `want to keep watching it.`,
    ``,
    `Notifications only — nothing was bought or sold.`,
  ].join("\n");
}
