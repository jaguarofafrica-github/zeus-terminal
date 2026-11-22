import { describe, expect, it } from "vitest";
import { openTestDatabase } from "../src/db/index.js";
import {
  ScannerService,
  DEFAULT_SCANNER_CONFIG,
  passesFilters,
  classifyToken,
  formatScanText,
} from "../src/scanner/index.js";
import type { PairInfo, TokenDiscoveryProvider } from "../src/providers/dexscreener.js";

const now = Date.now();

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
    buys24h: 700,
    sells24h: 300,
    priceChangeH1: 8,
    priceChangeH6: 20,
    priceChangeH24: 60,
    dexId: "raydium",
    pairAddress: "pair123",
    pairCreatedAt: now - 2 * 3_600_000,
    ...over,
  };
}

function fakeMarket(pairs: PairInfo[], profiles: string[]): TokenDiscoveryProvider & { calls: number } {
  const byMint = new Map(pairs.map((p) => [p.mintAddress, p]));
  const m = {
    calls: 0,
    getPairByMint: async (mint: string) => {
      m.calls += 1;
      return byMint.get(mint) ?? null;
    },
    getSolPriceUsd: async () => 150,
    getLatestTokenProfiles: async () => profiles.map((tokenAddress) => ({ tokenAddress, chainId: "solana" })),
    getTopBoostedTokens: async () => [],
  };
  return m;
}

describe("Zeus scanner filters and classification", () => {
  it("passes a strong token and classifies it new / trending / high-volume / buy-pressure", () => {
    expect(passesFilters(pair(), DEFAULT_SCANNER_CONFIG).passed).toBe(true);
    const c = classifyToken(pair(), DEFAULT_SCANNER_CONFIG, null, now);
    expect(c.categories).toContain("new");
    expect(c.categories).toContain("trending");
    expect(c.categories).toContain("high-volume");
    expect(c.categories).toContain("buy-pressure");
    expect(c.pressure).toBeCloseTo(70, 5);
  });

  it("rejects low liquidity, low volume and out-of-range mcap, with reasons", () => {
    const bad = passesFilters(
      pair({ liquidityUsd: 100, volumeUsd24h: 100, marketCapUsd: 99_000_000 }),
      DEFAULT_SCANNER_CONFIG,
    );
    expect(bad.passed).toBe(false);
    expect(bad.reasons.length).toBeGreaterThanOrEqual(3);
  });

  it("flags liquidity growth only against a higher previous liquidity", () => {
    const growth = classifyToken(pair({ liquidityUsd: 132_000 }), DEFAULT_SCANNER_CONFIG, 120_000, now);
    expect(growth.categories).toContain("liquidity-growth");
    expect(growth.growth).toBeCloseTo(10, 5);
    const flat = classifyToken(pair(), DEFAULT_SCANNER_CONFIG, 120_000, now);
    expect(flat.categories).not.toContain("liquidity-growth");
  });

  it("does not call an old token new, or a sell-heavy token buy-pressure", () => {
    const c = classifyToken(
      pair({ pairCreatedAt: now - 30 * 24 * 3_600_000, buys24h: 100, sells24h: 900 }),
      DEFAULT_SCANNER_CONFIG,
      null,
      now,
    );
    expect(c.categories).not.toContain("new");
    expect(c.categories).not.toContain("buy-pressure");
  });
});

describe("Zeus scanner service", () => {
  it("scans, filters, dedupes by pair and caches the result", async () => {
    const db = openTestDatabase();
    const good = pair();
    const lowLiq = pair({
      mintAddress: "Mint2222222222222222222222222222222222222222",
      symbol: "LOW",
      pairAddress: "pair-low",
      liquidityUsd: 10,
    });
    const samePair = pair({
      mintAddress: "Mint3333333333333333333333333333333333333333",
      symbol: "DUP",
      liquidityUsd: 50_000,
    });
    const market = fakeMarket([good, lowLiq, samePair], [
      good.mintAddress,
      lowLiq.mintAddress,
      samePair.mintAddress,
    ]);
    const svc = new ScannerService(db, market);

    const first = await svc.runScan("all");
    expect(first.totalCandidates).toBe(2); // good + low-liq; same pair deduped
    expect(first.passed).toBe(1);
    expect(first.results[0]?.pair.symbol).toBe("TEST");
    expect(first.fromCache).toBe(false);
    const callsAfterFirst = market.calls;

    const second = await svc.runScan("all");
    expect(second.fromCache).toBe(true);
    expect(market.calls).toBe(callsAfterFirst);

    // History was recorded (both scanned pairs, passed + failed).
    const history = svc.lastScan("all", 10);
    expect(history.length).toBe(2);
    expect(formatScanText(first, svc.getConfig())).toMatch(/TEST/);
    expect(formatScanText(first, svc.getConfig())).toMatch(/Boosted tokens are promoted/);
  });

  it("measures liquidity growth on a second scan after the cache expires", async () => {
    const db = openTestDatabase();
    const mint = "Mint4444444444444444444444444444444444444444";
    const market = fakeMarket(
      [pair({ mintAddress: mint, liquidityUsd: 100_000 })],
      [mint],
    );
    const svc = new ScannerService(db, market);
    await svc.runScan("all");
    // Expire the cache by saving the config (clears cache) and raise liquidity.
    svc.saveConfig({ ...DEFAULT_SCANNER_CONFIG, cacheTtlMs: 0 });
    const market2 = fakeMarket(
      [pair({ mintAddress: mint, liquidityUsd: 130_000 })],
      [mint],
    );
    const svc2 = new ScannerService(db, market2);
    const second = await svc2.runScan("all");
    expect(second.results[0]?.categories).toContain("liquidity-growth");
    expect(second.results[0]?.liquidityGrowthPct).toBeCloseTo(30, 5);
  });

  it("throws a clear error, with no fake results, when discovery fails", async () => {
    const db = openTestDatabase();
    const market: TokenDiscoveryProvider = {
      getPairByMint: async () => null,
      getSolPriceUsd: async () => null,
      getLatestTokenProfiles: async () => {
        throw new Error("DexScreener HTTP 500");
      },
      getTopBoostedTokens: async () => {
        throw new Error("DexScreener HTTP 500");
      },
    };
    const svc = new ScannerService(db, market);
    await expect(svc.runScan("all")).rejects.toThrow(/Scanner discovery failed/);
  });

  it("round-trips scanner settings", () => {
    const db = openTestDatabase();
    const svc = new ScannerService(db, fakeMarket([], []));
    svc.saveConfig({ ...DEFAULT_SCANNER_CONFIG, minLiquidityUsd: 25_000 });
    expect(svc.getConfig().minLiquidityUsd).toBe(25_000);
  });
});
