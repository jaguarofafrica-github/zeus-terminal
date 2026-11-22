/**
 * Token scanner — Phase 3, extended with chain / timeframe / source filters.
 *
 * Discovery: DexScreener latest token profiles (newest first — the
 * "newly listed" feed; there is no documented latest-pairs list endpoint)
 * + top boosted tokens, filtered to the user's chain. Boosted = paid
 * promotion, never presented as an endorsement or a trending signal.
 *
 * For each candidate mint we fetch its best-liquidity pair on the chosen
 * chain, de-duplicate by pair address, apply the user's filters
 * (liquidity, market cap, the selected window's volume/buys, DEX source),
 * score it with the 10-layer rubric, classify it (new / trending /
 * high-volume / buy-pressure / liquidity-growth), cache the result for
 * 60s keyed by kind + filters, and persist a snapshot row per pair in
 * scan_history so liquidity growth can be measured against the previous
 * scan and scan history can be reviewed later.
 *
 * Lists are paged (5 per page) from the cached result set — paging never
 * re-fetches from DexScreener. Results sort by 10-layer score, best
 * first (ties: newest first for New Pairs, highest volume otherwise).
 *
 * No trade is ever executed from a scan. A scan only lists tokens;
 * buying still goes through the Paper Trading preview + confirm flow,
 * and paper trading is Solana-only — other chains are scan-only.
 */
import type { ZeusDatabase } from "../db/index.js";
import type {
  PairInfo,
  TokenDiscoveryProvider,
} from "../providers/dexscreener.js";
import { scoreToken } from "../analysis/index.js";
import {
  DEFAULT_SCAN_FILTERS,
  DEFAULT_SCAN_THRESHOLDS,
  chainLabel,
  formatScanFiltersLine,
  formatThresholdsSummary,
  isScanChain,
  isScanTimeframe,
  resolveSource,
  timeframeHours,
  timeframeLabel,
  validateScanFilters,
  validateScanThresholds,
  windowThresholds,
  type ScanFilters,
  type ScanThresholds,
  type ScanTimeframe,
} from "./filters.js";
import type { RpcProvider } from "../providers/rpc.js";
import { logger } from "../utils/logger.js";
import { DIVIDER, fmtAge, fmtChange, fmtPrice, fmtUsdShort, scoreStars, shortMint } from "../utils/format.js";

export type ScanCategory =
  | "new"
  | "trending"
  | "high-volume"
  | "buy-pressure"
  | "liquidity-growth";

export type ScanKind = "new" | "trending" | "all";

export interface ScannerConfig {
  minLiquidityUsd: number;
  minMarketCapUsd: number;
  maxMarketCapUsd: number;
  minVolumeUsd24h: number;
  minBuys24h: number;
  /** User-set max token age filter (hours), or null for no age filter. */
  maxAgeFilterHours: number | null;
  /** User-set max top-10 holder share filter (%), or null for no filter. */
  maxTop10SharePct: number | null;
  /** A pair counts as "new" if created within this many hours. */
  maxAgeHours: number;
  /** Volume (24h) at or above this counts as high-volume. */
  highVolumeUsd24h: number;
  /** Volume (24h) + price move needed to count as trending. */
  trendingVolumeUsd24h: number;
  trendingPriceChangeH1Pct: number;
  /** Buys as a % of buys+sells at or above this counts as buy pressure. */
  minBuyPressurePct: number;
  /** Liquidity growth vs the previous scan, % at or above this counts. */
  minLiquidityGrowthPct: number;
  /** Max candidate mints fetched per scan run. */
  maxCandidates: number;
  /** How long a scan result is reused instead of re-fetching (ms). */
  cacheTtlMs: number;
}

export const DEFAULT_SCANNER_CONFIG: ScannerConfig = {
  minLiquidityUsd: 8000,
  minMarketCapUsd: 50000,
  maxMarketCapUsd: 5000000,
  minVolumeUsd24h: 40000,
  minBuys24h: 10,
  maxAgeFilterHours: null,
  maxTop10SharePct: null,
  maxAgeHours: 72,
  highVolumeUsd24h: 500000,
  trendingVolumeUsd24h: 500000,
  trendingPriceChangeH1Pct: 5,
  minBuyPressurePct: 60,
  minLiquidityGrowthPct: 10,
  maxCandidates: 30,
  cacheTtlMs: 60000,
};

export interface ScannedToken {
  pair: PairInfo;
  categories: ScanCategory[];
  passedFilters: boolean;
  filterReasons: string[];
  ageHours: number | null;
  buyPressurePct: number | null;
  liquidityGrowthPct: number | null;
  /** 10-layer score (market data only — no RPC for scanned chains). */
  score: number;
}

export interface ScanResult {
  kind: ScanKind;
  filters: ScanFilters;
  scannedAt: number;
  /** Pairs found on the chosen chain/source before quality filters. */
  discovered: number;
  totalCandidates: number;
  passed: number;
  results: ScannedToken[];
  fromCache: boolean;
  /** Honest source label shown in Telegram — boosted tokens are promoted. */
  sourceNote: string;
}

/** One page of a scan result — 5 tokens per page in Telegram. */
export const SCAN_PAGE_SIZE = 5;

export interface ScanPage<T> {
  items: T[];
  page: number;
  totalPages: number;
  total: number;
  /** 1-based range shown on this page (0–0 when empty). */
  start: number;
  end: number;
}

/** Pure pagination — clamps out-of-range pages, never re-fetches. */
export function paginate<T>(items: T[], page: number, pageSize = SCAN_PAGE_SIZE): ScanPage<T> {
  const totalPages = Math.max(1, Math.ceil(items.length / pageSize));
  const safePage = Math.min(Math.max(1, Math.floor(page) || 1), totalPages);
  const startIdx = (safePage - 1) * pageSize;
  const pageItems = items.slice(startIdx, startIdx + pageSize);
  return {
    items: pageItems,
    page: safePage,
    totalPages,
    total: items.length,
    start: items.length === 0 ? 0 : startIdx + 1,
    end: Math.min(items.length, startIdx + pageSize),
  };
}

export function ageHours(pair: PairInfo, nowMs = Date.now()): number | null {
  if (!pair.pairCreatedAt) return null;
  return Math.max(0, (nowMs - pair.pairCreatedAt) / 3_600_000);
}

export function buyPressurePct(pair: PairInfo): number | null {
  const total = pair.buys24h + pair.sells24h;
  if (total <= 0) return null;
  return (pair.buys24h / total) * 100;
}

/** Volume / buys for the selected window — the thresholds apply to the
 * matching window, not always to 24h. Missing window data reads as 0. */
export function windowVolume(pair: PairInfo, timeframe: ScanTimeframe): number {
  if (timeframe === "1h") return pair.volumeUsdH1 ?? 0;
  if (timeframe === "6h") return pair.volumeUsdH6 ?? 0;
  return pair.volumeUsd24h;
}

export function windowBuys(pair: PairInfo, timeframe: ScanTimeframe): number {
  if (timeframe === "1h") return pair.buysH1 ?? 0;
  if (timeframe === "6h") return pair.buysH6 ?? 0;
  return pair.buys24h;
}

export function windowSells(pair: PairInfo, timeframe: ScanTimeframe): number {
  if (timeframe === "1h") return pair.sellsH1 ?? 0;
  if (timeframe === "6h") return pair.sellsH6 ?? 0;
  return pair.sells24h;
}

/** Pure filter check — no I/O, so it is easy to test and to explain.
 * Volume / buys are checked on the selected window (see windowThresholds),
 * scaled from the user's base thresholds. Age and top-10 share only filter
 * when the user set them AND the value is known — unknown data never hides
 * a token, it just cannot be checked. */
export function passesFilters(
  pair: PairInfo,
  config: ScannerConfig,
  timeframe: ScanTimeframe = "24h",
  top10SharePct: number | null = null,
): { passed: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (pair.liquidityUsd < config.minLiquidityUsd) {
    reasons.push(`liquidity $${fmt(pair.liquidityUsd)} < min $${fmt(config.minLiquidityUsd)}`);
  }
  if (pair.marketCapUsd < config.minMarketCapUsd) {
    reasons.push(`mcap $${fmt(pair.marketCapUsd)} < min $${fmt(config.minMarketCapUsd)}`);
  }
  if (pair.marketCapUsd > config.maxMarketCapUsd) {
    reasons.push(`mcap $${fmt(pair.marketCapUsd)} > max $${fmt(config.maxMarketCapUsd)}`);
  }
  const window = windowThresholds(timeframe, config.minVolumeUsd24h, config.minBuys24h);
  const vol = windowVolume(pair, timeframe);
  const buys = windowBuys(pair, timeframe);
  if (vol < window.minVolumeUsd) {
    reasons.push(`${timeframe} volume $${fmt(vol)} < min $${fmt(window.minVolumeUsd)}`);
  }
  if (buys < window.minBuys) {
    reasons.push(`buys ${buys} < min ${window.minBuys} (${timeframe})`);
  }
  if (config.maxAgeFilterHours !== null) {
    const ageH = ageHours(pair);
    if (ageH !== null && ageH > config.maxAgeFilterHours) {
      reasons.push(`age ${ageH.toFixed(1)}h > max ${config.maxAgeFilterHours}h`);
    }
  }
  if (
    config.maxTop10SharePct !== null &&
    top10SharePct !== null &&
    top10SharePct > config.maxTop10SharePct
  ) {
    reasons.push(`top-10 holders ${top10SharePct.toFixed(1)}% > max ${config.maxTop10SharePct}%`);
  }
  return { passed: reasons.length === 0, reasons };
}

/** Pure classification — no I/O. Volume-based tags use the selected window. */
export function classifyToken(
  pair: PairInfo,
  config: ScannerConfig,
  previousLiquidityUsd: number | null,
  nowMs = Date.now(),
  timeframe: ScanTimeframe = "24h",
): { categories: ScanCategory[]; ageH: number | null; pressure: number | null; growth: number | null } {
  const categories: ScanCategory[] = [];
  const ageH = ageHours(pair, nowMs);
  const buys = windowBuys(pair, timeframe);
  const sells = windowSells(pair, timeframe);
  const total = buys + sells;
  const pressure = total > 0 ? (buys / total) * 100 : null;
  const vol = windowVolume(pair, timeframe);
  let growth: number | null = null;
  if (previousLiquidityUsd !== null && previousLiquidityUsd > 0) {
    growth = ((pair.liquidityUsd - previousLiquidityUsd) / previousLiquidityUsd) * 100;
  }
  if (ageH !== null && ageH <= config.maxAgeHours) categories.push("new");
  if (
    vol >= config.trendingVolumeUsd24h &&
    pair.priceChangeH1 !== null &&
    pair.priceChangeH1 >= config.trendingPriceChangeH1Pct
  ) {
    categories.push("trending");
  }
  if (vol >= config.highVolumeUsd24h) categories.push("high-volume");
  // An hour of trading has fewer transactions — lower the sample floor.
  const minTxns = timeframe === "1h" ? 10 : 20;
  if (pressure !== null && pressure >= config.minBuyPressurePct && total >= minTxns) {
    categories.push("buy-pressure");
  }
  if (growth !== null && growth >= config.minLiquidityGrowthPct) categories.push("liquidity-growth");
  return { categories, ageH, pressure, growth };
}

function fmt(n: number): string {
  return fmtUsdShort(n).replace("$", "");
}

export function formatScanText(
  result: ScanResult,
  config: ScannerConfig,
  opts: { page?: number; pageSize?: number } = {},
): string {
  const title =
    result.kind === "new"
      ? "🆕 NEW PAIRS"
      : result.kind === "trending"
        ? "🔥 TRENDING TOKENS"
        : "🔎 TOKEN SCANNER";
  const page = paginate(result.results, opts.page ?? 1, opts.pageSize ?? SCAN_PAGE_SIZE);
  const window = windowThresholds(result.filters.timeframe, config.minVolumeUsd24h, config.minBuys24h);
  const updatedAt = new Date(result.scannedAt).toLocaleTimeString("en-US", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  const discoveredNoun = result.kind === "new" ? "new pairs" : "pairs scanned";
  const lines = [
    `⚡ ZEUS TERMINAL`,
    title,
    DIVIDER,
    ``,
    formatScanFiltersLine(result.filters),
    ``,
    `Last updated ${updatedAt}${result.fromCache ? "  •  cached <1m" : ""}`,
    ...(result.passed === 0
      ? [`0 passed filters of ${result.discovered} ${discoveredNoun}`]
      : [
          `Showing ${page.start}–${page.end} of ${result.passed} tokens  •  Page ${page.page} of ${page.totalPages}`,
          `${result.passed} passed filters of ${result.discovered} ${discoveredNoun}`,
        ]),
    ``,
    `Filters: Liq ≥ $${fmt(config.minLiquidityUsd)}  •  MCAP $${fmt(config.minMarketCapUsd)}–$${fmt(config.maxMarketCapUsd)}`,
    `${result.filters.timeframe} Vol ≥ $${fmt(window.minVolumeUsd)}  •  Buys ≥ ${window.minBuys}`,
    ...(config.maxAgeFilterHours !== null || config.maxTop10SharePct !== null
      ? [
          [
            config.maxAgeFilterHours !== null ? `Age ≤ ${config.maxAgeFilterHours}h` : null,
            config.maxTop10SharePct !== null ? `Top-10 ≤ ${config.maxTop10SharePct}%` : null,
          ]
            .filter((x): x is string => x !== null)
            .join("  •  "),
        ]
      : []),
    ``,
  ];
  if (result.results.length === 0) {
    lines.push(
      DIVIDER,
      ``,
      `No tokens passed the filters in this scan.`,
      ``,
      `Try Scanner Settings to loosen a filter,`,
      `change the chain / timeframe / source,`,
      `or scan again in a few minutes.`,
    );
  } else {
    // One spaced block per token — 5 per page, best score first.
    for (const [i, r] of page.items.entries()) {
      const p = r.pair;
      const n = page.start + i;
      const buyPct =
        p.buys24h + p.sells24h > 0
          ? Math.round((p.buys24h / (p.buys24h + p.sells24h)) * 100)
          : null;
      const volLabel = result.filters.timeframe === "1h" ? "1h Vol" : result.filters.timeframe === "6h" ? "6h Vol" : "24h Vol";
      const volValue =
        result.filters.timeframe === "1h"
          ? p.volumeUsdH1 ?? 0
          : result.filters.timeframe === "6h"
            ? p.volumeUsdH6 ?? 0
            : p.volumeUsd24h;
      lines.push(
        DIVIDER,
        ``,
        `${n}.  ${p.symbol}  —  ${p.name && p.name !== p.symbol ? p.name : ""}`.trim(),
        ``,
        `Price:     ${fmtPrice(p.priceUsd)}`,
        `MCAP:      ${fmtUsdShort(p.marketCapUsd)}`,
        `Liquidity: ${fmtUsdShort(p.liquidityUsd)}`,
        `${volLabel}:   ${fmtUsdShort(volValue)}`,
        `1h:        ${fmtChange(p.priceChangeH1)}`,
        `Buys:      ${p.buys24h}  •  Sells: ${p.sells24h}${buyPct !== null ? `  •  ${buyPct}% buys` : ""}`,
        `Age:       ${fmtAge(r.ageHours)}  •  ${p.dexId || "—"}  •  ${chainLabel(p.chainId)}`,
        `Score:     ${r.score}/100 ${scoreStars(r.score)}`,
        r.categories.length > 0 ? `Tags:      ${r.categories.join("  •  ")}` : ``,
        ``,
        `Mint: ${shortMint(p.mintAddress)}`,
        ``,
      );
    }
    lines.push(`Tap a token below to preview it.`);
    if (page.totalPages > 1) {
      lines.push(`Tap Next ➡️ for more — ${result.passed} tokens passed, 5 per page.`);
    }
  }
  lines.push(
    ``,
    DIVIDER,
    ``,
    result.sourceNote,
    ``,
    `Scanner only — no trade is made from a scan.`,
    `Paper Trading only.`,
  );
  return lines.join("\n");
}

/** The filter screen: chain / timeframe / source pickers, then Scan.
 * Shows the active thresholds in one short line so the user sees what
 * the scan will require before tapping Scan. */
export function formatScanFiltersText(
  filters: ScanFilters,
  kind: ScanKind,
  thresholds: ScanThresholds = DEFAULT_SCAN_THRESHOLDS,
): string {
  const title =
    kind === "new" ? "🆕 NEW PAIRS" : kind === "trending" ? "🔥 TRENDING TOKENS" : "🔎 TOKEN SCANNER";
  return [
    `⚡ ZEUS TERMINAL`,
    `${title} — FILTERS`,
    DIVIDER,
    ``,
    `⛓️ Chain: ${chainLabel(filters.chain)}`,
    `⏱️ Timeframe: ${timeframeLabel(filters.timeframe)}`,
    `🔀 Source: ${filters.dexSource === "all" ? "All" : filters.dexSource}`,
    ``,
    `Thresholds: ${formatThresholdsSummary(thresholds, filters.timeframe)}`,
    `Edit them in 🔧 Scanner Settings.`,
    ``,
    `Pick a chain, a timeframe and a source below,`,
    `then tap 🔎 Scan. Your picks are saved for`,
    `the next scan too.`,
    ``,
    `Chains: Solana, BSC, Ethereum, Base, Arbitrum, TON.`,
    `Robinhood is not a blockchain, so it is not listed.`,
    ``,
    `Scanning is read-only discovery. Paper trading`,
    `stays Solana-only — other chains are scan-only.`,
  ].join("\n");
}

export class ScannerService {
  private db: ZeusDatabase | null;
  private market: TokenDiscoveryProvider;
  /** Solana RPC for the top-10 holder filter — only used when the user
   * actually set a max top-10 share (default OFF, so default scans make
   * no RPC calls at all). Null in tests / when RPC is unavailable. */
  private rpc: RpcProvider | null;
  /** Cache key: kind + user + chain + timeframe + source — a different
   * user (different thresholds) is a different result set. Paging reuses
   * the cached set. */
  private cache = new Map<string, { at: number; result: ScanResult }>();

  constructor(db: ZeusDatabase | null, market: TokenDiscoveryProvider, rpc: RpcProvider | null = null) {
    this.db = db;
    this.market = market;
    this.rpc = rpc;
  }

  private cacheKey(kind: ScanKind, filters: ScanFilters, userId: number | null): string {
    return `${kind}:${userId ?? 0}:${filters.chain}:${filters.timeframe}:${filters.dexSource}`;
  }

  /** Scanner cache snapshot for Developer diagnostics — counts only. */
  cacheStatus(): { entries: number; kinds: string[] } {
    return { entries: this.cache.size, kinds: [...this.cache.keys()] };
  }

  /** Per-user scan filters (chain / timeframe / source). Defaults when
   * no row exists yet. Unknown values in the DB fall back to defaults. */
  getScanFilters(userId: number): ScanFilters {
    if (!this.db) return { ...DEFAULT_SCAN_FILTERS };
    try {
      const row = this.db
        .prepare("SELECT chain, timeframe, dex_source FROM scan_filters WHERE user_id = ?")
        .get(userId) as { chain: string; timeframe: string; dex_source: string } | undefined;
      if (!row) return { ...DEFAULT_SCAN_FILTERS };
      const chain = isScanChain(row.chain) ? row.chain : DEFAULT_SCAN_FILTERS.chain;
      const timeframe = isScanTimeframe(row.timeframe) ? row.timeframe : DEFAULT_SCAN_FILTERS.timeframe;
      const dexSource = resolveSource(chain, row.dex_source ?? "all");
      return { chain, timeframe, dexSource };
    } catch {
      return { ...DEFAULT_SCAN_FILTERS };
    }
  }

  /** Save a filter patch. Validates first; changing chain resets an
   * invalid source to "all". Clears the scan cache — filters changed. */
  setScanFilters(userId: number, patch: Partial<ScanFilters>): ScanFilters {
    validateScanFilters(patch);
    const current = this.getScanFilters(userId);
    const next: ScanFilters = {
      chain: patch.chain ?? current.chain,
      timeframe: patch.timeframe ?? current.timeframe,
      dexSource:
        patch.dexSource !== undefined
          ? resolveSource(patch.chain ?? current.chain, patch.dexSource)
          : patch.chain !== undefined
            ? resolveSource(patch.chain, current.dexSource)
            : current.dexSource,
    };
    if (this.db) {
      this.db
        .prepare(
          `INSERT INTO scan_filters (user_id, chain, timeframe, dex_source, updated_at)
           VALUES (?, ?, ?, ?, datetime('now'))
           ON CONFLICT(user_id) DO UPDATE SET
             chain = excluded.chain, timeframe = excluded.timeframe,
             dex_source = excluded.dex_source, updated_at = datetime('now')`,
        )
        .run(userId, next.chain, next.timeframe, next.dexSource);
    }
    this.cache.clear();
    return next;
  }

  /** Cached result for these filters, if still fresh — lets the UI skip
   * the "Scanning…" flash on page turns and Refresh within the TTL. */
  peekCached(kind: ScanKind, filters: ScanFilters, userId: number | null = null): ScanResult | null {
    const key = this.cacheKey(kind, filters, userId);
    const cached = this.cache.get(key);
    if (!cached) return null;
    if (Date.now() - cached.at > this.getConfig(userId ?? undefined).cacheTtlMs) return null;
    return { ...cached.result, fromCache: true };
  }

  /** Global classification config (scanner_settings, id=1). With a
   * userId, the user's thresholds overlay the base thresholds — the
   * per-user values for liquidity, market cap, volume, buys, max age
   * and max top-10 share. Without one, the old global values apply. */
  getConfig(userId?: number): ScannerConfig {
    let base: ScannerConfig = { ...DEFAULT_SCANNER_CONFIG };
    if (this.db) {
      try {
        const row = this.db
          .prepare("SELECT config_json FROM scanner_settings WHERE id = 1")
          .get() as { config_json: string } | undefined;
        if (row) base = { ...base, ...JSON.parse(row.config_json) };
      } catch {
        // fall through with defaults
      }
    }
    if (userId === undefined) return base;
    const t = this.getThresholds(userId);
    return {
      ...base,
      minLiquidityUsd: t.minLiquidityUsd,
      minMarketCapUsd: t.minMarketCapUsd,
      maxMarketCapUsd: t.maxMarketCapUsd,
      minVolumeUsd24h: t.minVolumeUsd,
      minBuys24h: t.minBuys,
      maxAgeFilterHours: t.maxAgeHours,
      maxTop10SharePct: t.maxTop10SharePct,
    };
  }

  saveConfig(config: ScannerConfig): void {
    if (!this.db) return;
    this.db
      .prepare(
        `INSERT INTO scanner_settings (id, config_json, updated_at) VALUES (1, ?, datetime('now'))
         ON CONFLICT(id) DO UPDATE SET config_json = excluded.config_json, updated_at = datetime('now')`,
      )
      .run(JSON.stringify(config));
    this.cache.clear();
  }

  /** Per-user thresholds (scan_filters row). Missing row or bad stored
   * values fall back to the defaults, field by field. */
  getThresholds(userId: number): ScanThresholds {
    const fallback = { ...DEFAULT_SCAN_THRESHOLDS };
    if (!this.db) return fallback;
    try {
      const row = this.db
        .prepare(
          `SELECT min_liquidity_usd, min_mcap_usd, max_mcap_usd, min_volume_usd,
                  min_buys, max_age_hours, max_top10_share_pct
           FROM scan_filters WHERE user_id = ?`,
        )
        .get(userId) as Record<string, unknown> | undefined;
      if (!row) return fallback;
      const merged: ScanThresholds = {
        minLiquidityUsd: (row.min_liquidity_usd as number) ?? fallback.minLiquidityUsd,
        minMarketCapUsd: (row.min_mcap_usd as number) ?? fallback.minMarketCapUsd,
        maxMarketCapUsd: (row.max_mcap_usd as number) ?? fallback.maxMarketCapUsd,
        minVolumeUsd: (row.min_volume_usd as number) ?? fallback.minVolumeUsd,
        minBuys: (row.min_buys as number) ?? fallback.minBuys,
        maxAgeHours: (row.max_age_hours as number | null) ?? null,
        maxTop10SharePct: (row.max_top10_share_pct as number | null) ?? null,
      };
      try {
        return validateScanThresholds(merged, fallback);
      } catch {
        return fallback;
      }
    } catch {
      return fallback;
    }
  }

  /** Save a threshold patch for one user. Validates the merged result
   * first (min < max, ranges); clears the scan cache — thresholds changed. */
  setThresholds(userId: number, patch: Partial<ScanThresholds>): ScanThresholds {
    const next = validateScanThresholds(patch, this.getThresholds(userId));
    if (this.db) {
      this.db
        .prepare(
          `INSERT INTO scan_filters
             (user_id, min_liquidity_usd, min_mcap_usd, max_mcap_usd, min_volume_usd,
              min_buys, max_age_hours, max_top10_share_pct, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
           ON CONFLICT(user_id) DO UPDATE SET
             min_liquidity_usd = excluded.min_liquidity_usd,
             min_mcap_usd = excluded.min_mcap_usd,
             max_mcap_usd = excluded.max_mcap_usd,
             min_volume_usd = excluded.min_volume_usd,
             min_buys = excluded.min_buys,
             max_age_hours = excluded.max_age_hours,
             max_top10_share_pct = excluded.max_top10_share_pct,
             updated_at = datetime('now')`,
        )
        .run(
          userId,
          next.minLiquidityUsd,
          next.minMarketCapUsd,
          next.maxMarketCapUsd,
          next.minVolumeUsd,
          next.minBuys,
          next.maxAgeHours,
          next.maxTop10SharePct,
        );
    }
    this.cache.clear();
    return next;
  }

  /** Restore the defaults for one user (the old hardcoded behaviour). */
  resetThresholds(userId: number): ScanThresholds {
    return this.setThresholds(userId, { ...DEFAULT_SCAN_THRESHOLDS });
  }

  private previousLiquidity(pairAddress: string): number | null {
    if (!this.db) return null;
    try {
      const row = this.db
        .prepare(
          "SELECT liquidity_usd FROM scan_history WHERE pair_address = ? ORDER BY scanned_at DESC, id DESC LIMIT 1",
        )
        .get(pairAddress) as { liquidity_usd: number | null } | undefined;
      return row?.liquidity_usd ?? null;
    } catch {
      return null;
    }
  }

  private recordScan(kind: ScanKind, results: ScannedToken[], chain: string): void {
    if (!this.db) return;
    try {
      const stmt = this.db.prepare(
        `INSERT INTO scan_history
         (scan_kind, chain_id, mint_address, pair_address, symbol, price_usd, market_cap_usd, liquidity_usd,
          volume_usd_24h, buys_24h, sells_24h, price_change_h1, categories, passed_filters)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insert = this.db.transaction((rows: ScannedToken[]) => {
        for (const r of rows) {
          stmt.run(
            kind,
            chain,
            r.pair.mintAddress,
            r.pair.pairAddress,
            r.pair.symbol,
            r.pair.priceUsd,
            r.pair.marketCapUsd,
            r.pair.liquidityUsd,
            r.pair.volumeUsd24h,
            r.pair.buys24h,
            r.pair.sells24h,
            r.pair.priceChangeH1,
            JSON.stringify(r.categories),
            r.passedFilters ? 1 : 0,
          );
        }
      });
      insert(results);
    } catch (err) {
      logger.warn({ err }, "Could not record scan history");
    }
  }

  /**
   * Run a scan for one kind under the user's filters and thresholds.
   * `force` bypasses the result cache (Refresh) — provider caches (30s)
   * still apply. Paging calls runScan again without force and gets the
   * cached set, so page turns never re-fetch from DexScreener.
   * `userId` scopes the cache and loads that user's thresholds; without
   * it the global defaults apply (tests / diagnostics).
   */
  async runScan(
    kind: ScanKind,
    filters: ScanFilters = DEFAULT_SCAN_FILTERS,
    opts: { force?: boolean; userId?: number } = {},
  ): Promise<ScanResult> {
    const config = this.getConfig(opts.userId);
    const cacheKey = this.cacheKey(kind, filters, opts.userId ?? null);
    const cached = this.cache.get(cacheKey);
    if (!opts.force && cached && Date.now() - cached.at < config.cacheTtlMs) {
      return { ...cached.result, fromCache: true };
    }

    // Discovery: latest profiles first (newest first — the "newly listed"
    // feed), boosted as a second source. Either source failing must not
    // fake results — if both fail, throw.
    let profiles: { tokenAddress: string }[] = [];
    let boosted: { tokenAddress: string }[] = [];
    let profileErr: unknown = null;
    let boostErr: unknown = null;
    try {
      profiles = await this.market.getLatestTokenProfiles(filters.chain);
    } catch (err) {
      profileErr = err;
    }
    try {
      boosted = await this.market.getTopBoostedTokens(filters.chain);
    } catch (err) {
      boostErr = err;
    }
    if (profiles.length === 0 && boosted.length === 0) {
      if (profileErr || boostErr) {
        throw new Error(
          `Scanner discovery failed: ${profileErr instanceof Error ? profileErr.message : boostErr instanceof Error ? boostErr.message : "DexScreener unavailable"}. No tokens listed — try again later.`,
        );
      }
      const empty: ScanResult = {
        kind,
        filters: { ...filters },
        scannedAt: Date.now(),
        discovered: 0,
        totalCandidates: 0,
        passed: 0,
        results: [],
        fromCache: false,
        sourceNote: `Source: DexScreener latest profiles + top boosted (${chainLabel(filters.chain)}).`,
      };
      this.cache.set(cacheKey, { at: Date.now(), result: empty });
      return empty;
    }

    const seenMints = new Set<string>();
    const candidates: string[] = [];
    for (const p of [...profiles, ...boosted]) {
      if (seenMints.has(p.tokenAddress)) continue;
      seenMints.add(p.tokenAddress);
      candidates.push(p.tokenAddress);
      if (candidates.length >= config.maxCandidates) break;
    }

    // Fetch pairs in small batches to stay well under DexScreener's rate limit.
    // Chain-aware when the provider supports it; older providers fall back
    // to the Solana-only fetch (Solana scans only).
    const fetchPair = (mint: string): Promise<PairInfo | null> =>
      this.market.getPairByMintOnChain
        ? this.market.getPairByMintOnChain(filters.chain, mint)
        : this.market.getPairByMint(mint);
    const pairs: PairInfo[] = [];
    for (let i = 0; i < candidates.length; i += 5) {
      const batch = candidates.slice(i, i + 5);
      const settled = await Promise.allSettled(batch.map((m) => fetchPair(m)));
      for (const s of settled) {
        if (s.status === "fulfilled" && s.value) pairs.push(s.value);
      }
    }

    // Keep only pairs on the chosen chain and DEX source, de-duplicated
    // by pair address, keeping the highest-liquidity pair.
    const byPair = new Map<string, PairInfo>();
    for (const p of pairs) {
      if (p.chainId !== filters.chain) continue;
      if (filters.dexSource !== "all" && p.dexId !== filters.dexSource) continue;
      const existing = byPair.get(p.pairAddress);
      if (!existing || p.liquidityUsd > existing.liquidityUsd) byPair.set(p.pairAddress, p);
    }

    // Window-effective thresholds: "new" means created inside the window,
    // and the trending / high-volume bars scale with the window (an hour
    // of trading is a fraction of a day's).
    const hours = timeframeHours(filters.timeframe);
    const effectiveConfig: ScannerConfig = {
      ...config,
      maxAgeHours: Math.min(config.maxAgeHours, hours),
      trendingVolumeUsd24h: Math.round((config.trendingVolumeUsd24h * hours) / 24),
      highVolumeUsd24h: Math.round((config.highVolumeUsd24h * hours) / 24),
    };

    const now = Date.now();
    const all: ScannedToken[] = [];
    for (const pair of byPair.values()) {
      const prev = this.previousLiquidity(pair.pairAddress);
      const { categories, ageH, pressure, growth } = classifyToken(
        pair,
        effectiveConfig,
        prev,
        now,
        filters.timeframe,
      );
      const { passed, reasons } = passesFilters(pair, effectiveConfig, filters.timeframe);
      // 10-layer score on market data only (no RPC for scanned chains) —
      // used to surface the strongest tokens first.
      const score = scoreToken(pair, null).score;
      all.push({ pair, categories, passedFilters: passed, filterReasons: reasons, ageHours: ageH, buyPressurePct: pressure, liquidityGrowthPct: growth, score });
    }
    // Max top-10 holder share (user-set only, Solana only): enrich the
    // pairs that passed the market filters with on-chain holder data.
    // Unknown share (RPC failed / no supply) never hides a token — it
    // just cannot be checked. Default OFF costs no RPC calls at all.
    if (config.maxTop10SharePct !== null && filters.chain === "solana" && this.rpc) {
      const passed = all.filter((r) => r.passedFilters);
      const rpc = this.rpc;
      const maxShare = config.maxTop10SharePct;
      for (let i = 0; i < passed.length; i += 5) {
        const batch = passed.slice(i, i + 5);
        const settled = await Promise.allSettled(
          batch.map((r) => rpc.getMintInfo(r.pair.mintAddress)),
        );
        settled.forEach((s, j) => {
          if (s.status !== "fulfilled") return;
          const target = batch[j];
          if (!target) return;
          const share = s.value.top10SharePct;
          if (share !== null && share > maxShare) {
            target.passedFilters = false;
            target.filterReasons.push(`top-10 holders ${share.toFixed(1)}% > max ${maxShare}%`);
          }
        });
      }
    }
    this.recordScan(kind, all, filters.chain);

    let results = all.filter((r) => r.passedFilters);
    if (kind === "new") {
      results = results.filter((r) => r.categories.includes("new"));
    } else if (kind === "trending") {
      results = results.filter((r) => r.categories.includes("trending") || r.categories.includes("high-volume"));
    }
    // Best score first; ties break newest first for New Pairs, highest
    // volume otherwise. The feed itself is newest-first, so fresh pairs
    // are in the pool — the score only orders what is shown.
    results.sort(
      (a, b) =>
        b.score - a.score ||
        (kind === "new"
          ? (b.pair.pairCreatedAt ?? 0) - (a.pair.pairCreatedAt ?? 0)
          : b.pair.volumeUsd24h - a.pair.volumeUsd24h),
    );

    const result: ScanResult = {
      kind,
      filters: { ...filters },
      scannedAt: now,
      discovered: byPair.size,
      totalCandidates: byPair.size,
      passed: results.length,
      results,
      fromCache: false,
      sourceNote:
        `Source: DexScreener latest profiles + top boosted (${chainLabel(filters.chain)}). Boosted tokens are promoted listings, not endorsements.`,
    };
    this.cache.set(cacheKey, { at: Date.now(), result });
    logger.info(
      { kind, chain: filters.chain, timeframe: filters.timeframe, source: filters.dexSource, candidates: byPair.size, passed: results.length },
      "Zeus scanner run complete",
    );
    return result;
  }

  /** Most recent scan snapshot for a kind, newest first. */
  lastScan(kind: ScanKind, limit = 10): ScannedToken[] {
    if (!this.db) return [];
    try {
      const rows = this.db
        .prepare(
          `SELECT * FROM scan_history WHERE scan_kind = ? ORDER BY scanned_at DESC, id DESC LIMIT ?`,
        )
        .all(kind, limit) as Record<string, unknown>[];
      return rows.map((r) => ({
        pair: {
          mintAddress: String(r.mint_address),
          chainId: String(r.chain_id ?? "solana"),
          symbol: String(r.symbol ?? ""),
          name: String(r.symbol ?? ""),
          priceUsd: Number(r.price_usd ?? 0),
          marketCapUsd: Number(r.market_cap_usd ?? 0),
          fdvUsd: Number(r.market_cap_usd ?? 0),
          liquidityUsd: Number(r.liquidity_usd ?? 0),
          volumeUsd24h: Number(r.volume_usd_24h ?? 0),
          buys24h: Number(r.buys_24h ?? 0),
          sells24h: Number(r.sells_24h ?? 0),
          priceChangeH1: r.price_change_h1 === null ? null : Number(r.price_change_h1),
          priceChangeH6: null,
          priceChangeH24: null,
          dexId: "",
          pairAddress: String(r.pair_address),
          pairCreatedAt: null,
        },
        categories: JSON.parse(String(r.categories ?? "[]")) as ScanCategory[],
        passedFilters: Number(r.passed_filters) === 1,
        filterReasons: [],
        ageHours: null,
        buyPressurePct: null,
        liquidityGrowthPct: null,
        score: 0,
      }));
    } catch {
      return [];
    }
  }
}
