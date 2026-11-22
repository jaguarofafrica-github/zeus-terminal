import { describe, expect, it } from "vitest";
import { openTestDatabase } from "../src/db/index.js";
import { PaperTradingEngine } from "../src/trading/paperEngine.js";
import {
  ScannerService,
  DEFAULT_SCANNER_CONFIG,
  formatScanFiltersText,
  formatScanText,
  passesFilters,
} from "../src/scanner/index.js";
import {
  DEFAULT_SCAN_FILTERS,
  DEFAULT_SCAN_THRESHOLDS,
  formatThresholdsSummary,
  validateScanThresholds,
  windowThresholds,
} from "../src/scanner/filters.js";
import type { PairInfo, TokenDiscoveryProvider } from "../src/providers/dexscreener.js";
import type { RpcProvider } from "../src/providers/rpc.js";

const now = Date.now();
const USER_A = "7092747764";
const USER_B = "7092747765";

function pair(over: Partial<PairInfo> = {}): PairInfo {
  return {
    mintAddress: "Mint1111111111111111111111111111111111111111",
    chainId: "solana",
    symbol: "TEST",
    name: "Test Token",
    priceUsd: 0.001,
    marketCapUsd: 500_000,
    fdvUsd: 500_000,
    liquidityUsd: 120_000,
    volumeUsd24h: 1_000_000,
    volumeUsdH1: 80_000,
    volumeUsdH6: 400_000,
    buys24h: 700,
    sells24h: 300,
    buysH1: 60,
    sellsH1: 40,
    buysH6: 300,
    sellsH6: 200,
    priceChangeH1: 8,
    priceChangeH6: 20,
    priceChangeH24: 60,
    dexId: "raydium",
    pairAddress: "pair123",
    pairCreatedAt: now - 2 * 3_600_000,
    ...over,
  };
}

function fakeMarket(pairs: PairInfo[]): TokenDiscoveryProvider {
  const byKey = new Map(pairs.map((p) => [`${p.chainId}:${p.mintAddress}`, p]));
  const byMint = new Map(pairs.map((p) => [p.mintAddress, p]));
  return {
    getPairByMint: async (mint: string) => byMint.get(mint) ?? null,
    getPairByMintOnChain: async (chain: string, mint: string) =>
      byKey.get(`${chain}:${mint}`) ?? null,
    getSolPriceUsd: async () => 150,
    getLatestTokenProfiles: async (chain = "solana") =>
      pairs
        .filter((p) => p.chainId === chain)
        .map((p) => ({ tokenAddress: p.mintAddress, chainId: chain })),
    getTopBoostedTokens: async () => [],
  };
}

function fakeRpc(shares: Record<string, number | null>): RpcProvider & { calls: number } {
  const rpc = {
    calls: 0,
    getMintInfo: async (mint: string) => {
      rpc.calls += 1;
      return {
        mintAddress: mint,
        mintAuthority: null,
        freezeAuthority: null,
        supply: 1_000_000,
        decimals: 6,
        largestAccounts: [],
        top10SharePct: shares[mint] ?? null,
        largestHolderSharePct: null,
        tokenProgram: "UNKNOWN",
        holderCount: null,
        verified: true,
      };
    },
  };
  return rpc as unknown as RpcProvider & { calls: number };
}

function userId(db: ReturnType<typeof openTestDatabase>, telegramId: string): number {
  return new PaperTradingEngine(db).ensureUser(telegramId);
}

describe("scan thresholds — defaults equal the old hardcoded behaviour", () => {
  it("fresh user gets the old values, with age and top-10 off", () => {
    const db = openTestDatabase();
    const svc = new ScannerService(db, fakeMarket([]));
    expect(svc.getThresholds(userId(db, USER_A))).toEqual(DEFAULT_SCAN_THRESHOLDS);
    expect(DEFAULT_SCAN_THRESHOLDS).toEqual({
      minLiquidityUsd: 8000,
      minMarketCapUsd: 50000,
      maxMarketCapUsd: 5000000,
      minVolumeUsd: 40000,
      minBuys: 10,
      maxAgeHours: null,
      maxTop10SharePct: null,
    });
  });

  it("per-user config overlays thresholds on the global config", () => {
    const db = openTestDatabase();
    const svc = new ScannerService(db, fakeMarket([]));
    const uid = userId(db, USER_A);
    const cfg = svc.getConfig(uid);
    expect(cfg.minLiquidityUsd).toBe(DEFAULT_SCANNER_CONFIG.minLiquidityUsd);
    expect(cfg.minMarketCapUsd).toBe(DEFAULT_SCANNER_CONFIG.minMarketCapUsd);
    expect(cfg.maxMarketCapUsd).toBe(DEFAULT_SCANNER_CONFIG.maxMarketCapUsd);
    expect(cfg.minVolumeUsd24h).toBe(DEFAULT_SCANNER_CONFIG.minVolumeUsd24h);
    expect(cfg.minBuys24h).toBe(DEFAULT_SCANNER_CONFIG.minBuys24h);
    expect(cfg.maxAgeFilterHours).toBeNull();
    expect(cfg.maxTop10SharePct).toBeNull();
  });

  it("global config without a user is unchanged", () => {
    const db = openTestDatabase();
    const svc = new ScannerService(db, fakeMarket([]));
    expect(svc.getConfig()).toEqual(DEFAULT_SCANNER_CONFIG);
    expect(svc.getConfig().minLiquidityUsd).toBe(8000);
  });
});

describe("scan thresholds — validation", () => {
  it("rejects negative money values", () => {
    expect(() => validateScanThresholds({ minLiquidityUsd: -1 })).toThrow(/Min liquidity/);
    expect(() => validateScanThresholds({ minVolumeUsd: -100 })).toThrow(/Min volume/);
    expect(() => validateScanThresholds({ maxMarketCapUsd: -5 })).toThrow(/Max market cap/);
  });

  it("rejects min market cap >= max market cap", () => {
    expect(() =>
      validateScanThresholds({ minMarketCapUsd: 100000, maxMarketCapUsd: 50000 }),
    ).toThrow(/less than max market cap/);
    expect(() =>
      validateScanThresholds({ minMarketCapUsd: 50000 }, { ...DEFAULT_SCAN_THRESHOLDS, maxMarketCapUsd: 50000 }),
    ).toThrow(/less than max market cap/);
  });

  it("rejects non-integer and negative min buys", () => {
    expect(() => validateScanThresholds({ minBuys: 2.5 })).toThrow(/whole number/);
    expect(() => validateScanThresholds({ minBuys: -1 })).toThrow(/whole number/);
  });

  it("rejects max age <= 0 and max top-10 outside 0–100", () => {
    expect(() => validateScanThresholds({ maxAgeHours: 0 })).toThrow(/Max age/);
    expect(() => validateScanThresholds({ maxAgeHours: -24 })).toThrow(/Max age/);
    expect(() => validateScanThresholds({ maxTop10SharePct: 101 })).toThrow(/0 to 100/);
    expect(() => validateScanThresholds({ maxTop10SharePct: -1 })).toThrow(/0 to 100/);
  });

  it("accepts null (off) for max age and max top-10", () => {
    expect(
      validateScanThresholds({ maxAgeHours: null, maxTop10SharePct: null }),
    ).toMatchObject({ maxAgeHours: null, maxTop10SharePct: null });
    expect(validateScanThresholds({ maxAgeHours: 24, maxTop10SharePct: 40 })).toMatchObject({
      maxAgeHours: 24,
      maxTop10SharePct: 40,
    });
  });
});

describe("scan thresholds — window scaling follows the user's base values", () => {
  it("1h scales the custom base down, 6h/24h use the base as-is", () => {
    expect(windowThresholds("1h", 80000, 20)).toEqual({ minVolumeUsd: 2000, minBuys: 10 });
    expect(windowThresholds("6h", 80000, 20)).toEqual({ minVolumeUsd: 80000, minBuys: 20 });
    expect(windowThresholds("24h", 80000, 20)).toEqual({ minVolumeUsd: 80000, minBuys: 20 });
    // Defaults unchanged.
    expect(windowThresholds("1h")).toEqual({ minVolumeUsd: 1000, minBuys: 5 });
    expect(windowThresholds("24h")).toEqual({ minVolumeUsd: 40000, minBuys: 10 });
  });
});

describe("scan thresholds — passesFilters honours custom values", () => {
  it("a higher min liquidity excludes a token that passed at the default", () => {
    const p = pair();
    expect(passesFilters(p, DEFAULT_SCANNER_CONFIG).passed).toBe(true);
    const strict = { ...DEFAULT_SCANNER_CONFIG, minLiquidityUsd: 200_000 };
    const res = passesFilters(p, strict);
    expect(res.passed).toBe(false);
    expect(res.reasons.join(" ")).toMatch(/liquidity/);
  });

  it("a narrower market cap band excludes outside tokens", () => {
    const p = pair({ marketCapUsd: 500_000 });
    const band = { ...DEFAULT_SCANNER_CONFIG, minMarketCapUsd: 600_000, maxMarketCapUsd: 5_000_000 };
    expect(passesFilters(p, band).passed).toBe(false);
    const band2 = { ...DEFAULT_SCANNER_CONFIG, minMarketCapUsd: 50_000, maxMarketCapUsd: 400_000 };
    expect(passesFilters(p, band2).passed).toBe(false);
  });

  it("max age excludes old pairs and passes young ones; unknown age passes", () => {
    const old = pair({ pairCreatedAt: now - 48 * 3_600_000 });
    const young = pair({ pairCreatedAt: now - 1 * 3_600_000 });
    const unknownAge = pair({ pairCreatedAt: null });
    const cfg = { ...DEFAULT_SCANNER_CONFIG, maxAgeFilterHours: 24 };
    expect(passesFilters(old, cfg).passed).toBe(false);
    expect(passesFilters(young, cfg).passed).toBe(true);
    expect(passesFilters(unknownAge, cfg).passed).toBe(true);
  });

  it("max top-10 excludes a concentrated token only when the share is known", () => {
    const cfg = { ...DEFAULT_SCANNER_CONFIG, maxTop10SharePct: 40 };
    expect(passesFilters(pair(), cfg, "24h", 55).passed).toBe(false);
    expect(passesFilters(pair(), cfg, "24h", 30).passed).toBe(true);
    expect(passesFilters(pair(), cfg, "24h", null).passed).toBe(true);
  });

  it("custom min volume / buys apply to the selected window", () => {
    const cfg = { ...DEFAULT_SCANNER_CONFIG, minVolumeUsd24h: 100_000, minBuys24h: 100 };
    // 1h window scales down: 100_000/40 = 2_500 vol, 100/2 = 50 buys.
    expect(passesFilters(pair(), cfg, "1h").passed).toBe(true); // 80k vol, 60 buys
    const strict = { ...DEFAULT_SCANNER_CONFIG, minVolumeUsd24h: 4_000_000, minBuys24h: 100 };
    expect(passesFilters(pair(), strict, "1h").passed).toBe(false); // 80k < 100k
  });
});

describe("scan thresholds — persistence and reset", () => {
  it("round-trips custom thresholds per user, independently", () => {
    const db = openTestDatabase();
    const svc = new ScannerService(db, fakeMarket([]));
    const a = userId(db, USER_A);
    const b = userId(db, USER_B);
    svc.setThresholds(a, { minLiquidityUsd: 25_000, maxAgeHours: 24 });
    expect(svc.getThresholds(a)).toMatchObject({ minLiquidityUsd: 25_000, maxAgeHours: 24 });
    expect(svc.getThresholds(b)).toEqual(DEFAULT_SCAN_THRESHOLDS);
    svc.setThresholds(a, { maxTop10SharePct: 40 });
    expect(svc.getThresholds(a)).toMatchObject({ maxTop10SharePct: 40, minLiquidityUsd: 25_000 });
  });

  it("reset restores the defaults", () => {
    const db = openTestDatabase();
    const svc = new ScannerService(db, fakeMarket([]));
    const uid = userId(db, USER_A);
    svc.setThresholds(uid, { minLiquidityUsd: 25_000, maxAgeHours: 24, maxTop10SharePct: 40 });
    expect(svc.resetThresholds(uid)).toEqual(DEFAULT_SCAN_THRESHOLDS);
    expect(svc.getThresholds(uid)).toEqual(DEFAULT_SCAN_THRESHOLDS);
  });

  it("setThresholds rejects an invalid merged set and keeps the old values", () => {
    const db = openTestDatabase();
    const svc = new ScannerService(db, fakeMarket([]));
    const uid = userId(db, USER_A);
    expect(() => svc.setThresholds(uid, { minMarketCapUsd: 9_000_000 })).toThrow(/less than max/);
    expect(svc.getThresholds(uid)).toEqual(DEFAULT_SCAN_THRESHOLDS);
  });
});

describe("scan thresholds — scanner uses per-user thresholds", () => {
  it("a strict user sees fewer tokens than a default user on the same feed", async () => {
    const p1 = pair();
    const p2 = pair({
      mintAddress: "Mint2222222222222222222222222222222222222222",
      pairAddress: "pair222",
      symbol: "THIN",
      liquidityUsd: 9_000,
    });
    const db = openTestDatabase();
    const svc = new ScannerService(db, fakeMarket([p1, p2]));
    const a = userId(db, USER_A);
    const b = userId(db, USER_B);
    svc.setThresholds(a, { minLiquidityUsd: 50_000 });
    const strict = await svc.runScan("all", DEFAULT_SCAN_FILTERS, { force: true, userId: a });
    const normal = await svc.runScan("all", DEFAULT_SCAN_FILTERS, { force: true, userId: b });
    expect(strict.passed).toBe(1);
    expect(strict.results[0].pair.symbol).toBe("TEST");
    expect(normal.passed).toBe(2);
  });

  it("max age filter drops old pairs from a scan", async () => {
    const young = pair();
    const old = pair({
      mintAddress: "Mint3333333333333333333333333333333333333333",
      pairAddress: "pair333",
      symbol: "OLD",
      pairCreatedAt: now - 72 * 3_600_000,
    });
    const db = openTestDatabase();
    const svc = new ScannerService(db, fakeMarket([young, old]));
    const uid = userId(db, USER_A);
    svc.setThresholds(uid, { maxAgeHours: 24 });
    const res = await svc.runScan("all", DEFAULT_SCAN_FILTERS, { force: true, userId: uid });
    expect(res.passed).toBe(1);
    expect(res.results[0].pair.symbol).toBe("TEST");
  });

  it("top-10 filter only runs on Solana when set, and unknown share keeps the token", async () => {
    const concentrated = pair();
    const clean = pair({
      mintAddress: "Mint4444444444444444444444444444444444444444",
      pairAddress: "pair444",
      symbol: "CLEAN",
    });
    const unknown = pair({
      mintAddress: "Mint5555555555555555555555555555555555555555",
      pairAddress: "pair555",
      symbol: "NODATA",
    });
    const db = openTestDatabase();
    const rpc = fakeRpc({
      [concentrated.mintAddress]: 65,
      [clean.mintAddress]: 20,
      [unknown.mintAddress]: null,
    });
    const svc = new ScannerService(db, fakeMarket([concentrated, clean, unknown]), rpc);
    const uid = userId(db, USER_A);
    svc.setThresholds(uid, { maxTop10SharePct: 40 });
    const res = await svc.runScan("all", DEFAULT_SCAN_FILTERS, { force: true, userId: uid });
    expect(res.passed).toBe(2);
    expect(res.results.map((r) => r.pair.symbol).sort()).toEqual(["CLEAN", "NODATA"]);
    expect(rpc.calls).toBe(3);
  });

  it("no RPC calls when the top-10 filter is off, and none on other chains", async () => {
    const p = pair();
    const db = openTestDatabase();
    const rpc = fakeRpc({ [p.mintAddress]: 90 });
    const svc = new ScannerService(db, fakeMarket([p]), rpc);
    const uid = userId(db, USER_A);
    await svc.runScan("all", DEFAULT_SCAN_FILTERS, { force: true, userId: uid });
    expect(rpc.calls).toBe(0);
    svc.setThresholds(uid, { maxTop10SharePct: 40 });
    const bsc = await svc.runScan(
      "all",
      { ...DEFAULT_SCAN_FILTERS, chain: "bsc" },
      { force: true, userId: uid },
    );
    expect(bsc.passed).toBe(0); // no BSC pairs in the fake feed
    expect(rpc.calls).toBe(0);
  });
});

describe("scan thresholds — display", () => {
  it("summarises thresholds in one short line, including age/top-10 when set", () => {
    const line = formatThresholdsSummary(DEFAULT_SCAN_THRESHOLDS, "24h");
    expect(line).toMatch(/Liq ≥ \$8k/);
    expect(line).toMatch(/MC \$50k–\$5M/);
    expect(line).toMatch(/24h Vol ≥ \$40k/);
    expect(line).toMatch(/Buys ≥ 10/);
    expect(line).not.toMatch(/Age/);
    const strict = formatThresholdsSummary(
      { ...DEFAULT_SCAN_THRESHOLDS, maxAgeHours: 24, maxTop10SharePct: 40 },
      "1h",
    );
    expect(strict).toMatch(/Age ≤ 24h/);
    expect(strict).toMatch(/Top-10 ≤ 40%/);
    expect(strict).toMatch(/1h Vol ≥ \$1k/);
  });

  it("filter screen shows the thresholds summary", () => {
    const text = formatScanFiltersText(DEFAULT_SCAN_FILTERS, "all", DEFAULT_SCAN_THRESHOLDS);
    expect(text).toMatch(/Thresholds: Liq ≥ \$8k/);
    expect(text).toMatch(/Scanner Settings/);
  });

  it("scan results show the active thresholds at the top", async () => {
    const db = openTestDatabase();
    const svc = new ScannerService(db, fakeMarket([pair()]));
    const uid = userId(db, USER_A);
    svc.setThresholds(uid, { minLiquidityUsd: 25_000, maxAgeHours: 24 });
    const res = await svc.runScan("all", DEFAULT_SCAN_FILTERS, { force: true, userId: uid });
    const text = formatScanText(res, svc.getConfig(uid));
    expect(text).toMatch(/Liq ≥ \$25\.0K/);
    expect(text).toMatch(/Age ≤ 24h/);
  });
});
