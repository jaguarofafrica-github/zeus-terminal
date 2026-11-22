/**
 * Scan filters — chain / timeframe / DEX source.
 *
 * Pure data + validation, no I/O, so it is easy to test and to explain.
 * Scanning is read-only discovery; paper trading stays Solana-only.
 *
 * Chains are DexScreener chainId slugs. Robinhood is NOT a chain — it is
 * not offered here, and any attempt to use it as one is rejected with a
 * plain message (see NOT_A_CHAIN_MESSAGE).
 */

export type ScanChain = "solana" | "bsc" | "ethereum" | "base" | "arbitrum" | "ton";
export type ScanTimeframe = "1h" | "6h" | "24h";
export type ScanDexSource = string; // "all" or a DexScreener dexId, e.g. "raydium"

export interface ScanFilters {
  chain: ScanChain;
  timeframe: ScanTimeframe;
  dexSource: ScanDexSource;
}

export const DEFAULT_SCAN_FILTERS: ScanFilters = {
  chain: "solana",
  timeframe: "24h",
  dexSource: "all",
};

export const SCAN_CHAINS: { id: ScanChain; label: string; short: string }[] = [
  { id: "solana", label: "Solana", short: "SOL" },
  { id: "bsc", label: "BSC", short: "BSC" },
  { id: "ethereum", label: "Ethereum", short: "ETH" },
  { id: "base", label: "Base", short: "BASE" },
  { id: "arbitrum", label: "Arbitrum", short: "ARB" },
  { id: "ton", label: "TON", short: "TON" },
];

export const SCAN_TIMEFRAMES: { id: ScanTimeframe; label: string; hours: number }[] = [
  { id: "1h", label: "Past 1 hour", hours: 1 },
  { id: "6h", label: "Past 6 hours", hours: 6 },
  { id: "24h", label: "Past 24 hours", hours: 24 },
];

/** DEX sources offered per chain (DexScreener dexId slugs). "all" is always first. */
export const SOURCES_PER_CHAIN: Record<ScanChain, { id: string; label: string }[]> = {
  solana: [
    { id: "all", label: "All" },
    { id: "pumpfun", label: "Pump.fun" },
    { id: "pumpswap", label: "PumpSwap" },
    { id: "raydium", label: "Raydium" },
  ],
  bsc: [
    { id: "all", label: "All" },
    { id: "pancakeswap", label: "PancakeSwap" },
  ],
  ethereum: [
    { id: "all", label: "All" },
    { id: "uniswap", label: "Uniswap" },
  ],
  base: [
    { id: "all", label: "All" },
    { id: "uniswap", label: "Uniswap" },
    { id: "aerodrome", label: "Aerodrome" },
  ],
  arbitrum: [
    { id: "all", label: "All" },
    { id: "uniswap", label: "Uniswap" },
    { id: "camelot", label: "Camelot" },
  ],
  ton: [
    { id: "all", label: "All" },
    { id: "dedust", label: "DeDust" },
    { id: "stonfi", label: "STON.fi" },
  ],
};

export const NOT_A_CHAIN_MESSAGE =
  "Robinhood is not a blockchain — it has no tokens to scan. Pick a chain above (Solana, BSC, Ethereum, Base, Arbitrum or TON).";

export function isScanChain(value: string): value is ScanChain {
  return SCAN_CHAINS.some((c) => c.id === value);
}

export function isScanTimeframe(value: string): value is ScanTimeframe {
  return SCAN_TIMEFRAMES.some((t) => t.id === value);
}

export function chainLabel(chain: string): string {
  return SCAN_CHAINS.find((c) => c.id === chain)?.label ?? chain;
}

export function timeframeHours(timeframe: ScanTimeframe): number {
  return SCAN_TIMEFRAMES.find((t) => t.id === timeframe)?.hours ?? 24;
}

export function timeframeLabel(timeframe: ScanTimeframe): string {
  return SCAN_TIMEFRAMES.find((t) => t.id === timeframe)?.label ?? "Past 24 hours";
}

export function sourcesForChain(chain: ScanChain): { id: string; label: string }[] {
  return SOURCES_PER_CHAIN[chain] ?? [{ id: "all", label: "All" }];
}

export function sourceLabel(chain: ScanChain, source: string): string {
  return sourcesForChain(chain).find((s) => s.id === source)?.label ?? source;
}

export function isValidSourceForChain(chain: ScanChain, source: string): boolean {
  return sourcesForChain(chain).some((s) => s.id === source);
}

/** When the chain changes, a source that does not exist on the new chain
 * resets to "all" instead of silently filtering everything out. */
export function resolveSource(chain: ScanChain, source: string): string {
  return isValidSourceForChain(chain, source) ? source : "all";
}

/**
 * Volume / buy thresholds for the chosen window. The base values are the
 * user's thresholds (defaults 40,000 / 10, the old hardcoded values); the
 * 1h window scales them down ($1,000 / 5 buys at the defaults) because an
 * hour of activity is a fraction of a day's. The 6h window keeps the base
 * thresholds applied to the 6h window.
 */
export function windowThresholds(
  timeframe: ScanTimeframe,
  minVolumeUsd = 40_000,
  minBuys = 10,
): { minVolumeUsd: number; minBuys: number } {
  if (timeframe === "1h") {
    return {
      minVolumeUsd: Math.max(1, Math.round(minVolumeUsd / 40)),
      minBuys: Math.max(1, Math.round(minBuys / 2)),
    };
  }
  return { minVolumeUsd, minBuys };
}

/**
 * Per-user scan thresholds — the numbers the user can customize in
 * Scanner Settings. Defaults equal the old hardcoded scanner behaviour
 * exactly, so nothing changes until the user edits a value.
 * maxAgeHours / maxTop10SharePct are null when OFF (no filter), which is
 * the old behaviour — the scanner never had either filter.
 */
export interface ScanThresholds {
  minLiquidityUsd: number;
  minMarketCapUsd: number;
  maxMarketCapUsd: number;
  /** Base min volume (24h value); the window scaling applies on top. */
  minVolumeUsd: number;
  /** Base min buys (24h value); the window scaling applies on top. */
  minBuys: number;
  /** Max token age in hours, or null for no age filter. */
  maxAgeHours: number | null;
  /** Max top-10 holder share in %, or null for no filter. */
  maxTop10SharePct: number | null;
}

export const DEFAULT_SCAN_THRESHOLDS: ScanThresholds = {
  minLiquidityUsd: 8000,
  minMarketCapUsd: 50000,
  maxMarketCapUsd: 5000000,
  minVolumeUsd: 40000,
  minBuys: 10,
  maxAgeHours: null,
  maxTop10SharePct: null,
};

const MAX_MONEY_USD = 1e12;
const MAX_BUYS = 1_000_000;
const MAX_AGE_HOURS = 24 * 365; // one year

function isMoney(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= MAX_MONEY_USD;
}

/** Validate a merged threshold set (patch applied on top of current).
 * Throws a plain-language error naming the bad value. */
export function validateScanThresholds(
  patch: Partial<ScanThresholds>,
  current: ScanThresholds = DEFAULT_SCAN_THRESHOLDS,
): ScanThresholds {
  const next: ScanThresholds = { ...current, ...patch };
  if (!isMoney(next.minLiquidityUsd)) {
    throw new Error("Min liquidity must be a number from 0 to $1,000,000,000,000.");
  }
  if (!isMoney(next.minMarketCapUsd)) {
    throw new Error("Min market cap must be a number from 0 to $1,000,000,000,000.");
  }
  if (!isMoney(next.maxMarketCapUsd)) {
    throw new Error("Max market cap must be a number from 0 to $1,000,000,000,000.");
  }
  if (next.minMarketCapUsd >= next.maxMarketCapUsd) {
    throw new Error(
      `Min market cap ($${next.minMarketCapUsd.toLocaleString()}) must be less than max market cap ($${next.maxMarketCapUsd.toLocaleString()}).`,
    );
  }
  if (!isMoney(next.minVolumeUsd)) {
    throw new Error("Min volume must be a number from 0 to $1,000,000,000,000.");
  }
  if (
    typeof next.minBuys !== "number" ||
    !Number.isFinite(next.minBuys) ||
    !Number.isInteger(next.minBuys) ||
    next.minBuys < 0 ||
    next.minBuys > MAX_BUYS
  ) {
    throw new Error("Min buys must be a whole number from 0 to 1,000,000.");
  }
  if (
    next.maxAgeHours !== null &&
    (typeof next.maxAgeHours !== "number" ||
      !Number.isFinite(next.maxAgeHours) ||
      next.maxAgeHours <= 0 ||
      next.maxAgeHours > MAX_AGE_HOURS)
  ) {
    throw new Error("Max age must be a number of hours greater than 0 (up to 8,760), or turned off.");
  }
  if (
    next.maxTop10SharePct !== null &&
    (typeof next.maxTop10SharePct !== "number" ||
      !Number.isFinite(next.maxTop10SharePct) ||
      next.maxTop10SharePct < 0 ||
      next.maxTop10SharePct > 100)
  ) {
    throw new Error("Max top-10 holder share must be a number from 0 to 100 (%).");
  }
  return next;
}

/** Short one-line summary of the active thresholds, for scan screens.
 * Volume / buys are shown window-effective. */
export function formatThresholdsSummary(
  t: ScanThresholds,
  timeframe: ScanTimeframe,
): string {
  const window = windowThresholds(timeframe, t.minVolumeUsd, t.minBuys);
  const money = (n: number): string =>
    n >= 1_000_000
      ? `$${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1).replace(/\.0$/, "")}M`
      : n >= 1000
        ? `$${Math.round(n / 1000)}k`
        : `$${n}`;
  const parts = [
    `Liq ≥ ${money(t.minLiquidityUsd)}`,
    `MC ${money(t.minMarketCapUsd)}–${money(t.maxMarketCapUsd)}`,
    `${timeframe} Vol ≥ ${money(window.minVolumeUsd)}`,
    `Buys ≥ ${window.minBuys}`,
  ];
  if (t.maxAgeHours !== null) parts.push(`Age ≤ ${t.maxAgeHours}h`);
  if (t.maxTop10SharePct !== null) parts.push(`Top-10 ≤ ${t.maxTop10SharePct}%`);
  return parts.join("  •  ");
}

/** Validate a stored / incoming filter patch. Throws a plain-language error. */
export function validateScanFilters(patch: Partial<ScanFilters>): void {
  if (patch.chain !== undefined && !isScanChain(patch.chain)) {
    if (String(patch.chain).toLowerCase() === "robinhood") throw new Error(NOT_A_CHAIN_MESSAGE);
    throw new Error(`Unknown chain: ${patch.chain}. Pick Solana, BSC, Ethereum, Base, Arbitrum or TON.`);
  }
  if (patch.timeframe !== undefined && !isScanTimeframe(patch.timeframe)) {
    throw new Error(`Unknown timeframe: ${patch.timeframe}. Pick Past 1 hour, Past 6 hours or Past 24 hours.`);
  }
  if (patch.dexSource !== undefined && typeof patch.dexSource !== "string") {
    throw new Error("Unknown source. Pick one of the sources listed for the chain.");
  }
}

/** One-line summary shown at the top of every scan result screen. */
export function formatScanFiltersLine(f: ScanFilters): string {
  return `Chain: ${chainLabel(f.chain)}  •  Window: ${timeframeLabel(f.timeframe)}  •  Source: ${sourceLabel(f.chain, f.dexSource)}`;
}
