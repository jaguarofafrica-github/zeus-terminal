import { describe, expect, it } from "vitest";
import { openTestDatabase } from "../src/db/index.js";
import {
  ScannerService,
  DEFAULT_SCANNER_CONFIG,
  formatScanText,
  paginate,
} from "../src/scanner/index.js";
import { scoreToken } from "../src/analysis/index.js";
import type { PairInfo, TokenDiscoveryProvider } from "../src/providers/dexscreener.js";
import type { ScanFilters } from "../src/scanner/filters.js";

const now = Date.now();
const F24: ScanFilters = { chain: "solana", timeframe: "24h", dexSource: "all" };

function pair(i: number, over: Partial<PairInfo> = {}): PairInfo {
  return {
    mintAddress: `Mint${String(i).padStart(40, "0")}`,
    chainId: "solana",
    symbol: `T${i}`,
    name: `Test Token ${i}`,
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
    pairAddress: `pair-${i}`,
    pairCreatedAt: now - 2 * 3_600_000,
    ...over,
  };
}

function fakeMarket(pairs: PairInfo[]): TokenDiscoveryProvider & { calls: number } {
  const byMint = new Map(pairs.map((p) => [p.mintAddress, p]));
  const m = {
    calls: 0,
    getPairByMint: async (mint: string) => {
      m.calls += 1;
      return byMint.get(mint) ?? null;
    },
    getPairByMintOnChain: async (_chain: string, mint: string) => {
      m.calls += 1;
      return byMint.get(mint) ?? null;
    },
    getSolPriceUsd: async () => 150,
    getLatestTokenProfiles: async () => pairs.map((p) => ({ tokenAddress: p.mintAddress, chainId: "solana" })),
    getTopBoostedTokens: async () => [],
  };
  return m;
}

describe("pagination — pure page slicing", () => {
  it("pages 12 items 5 per page, clamping out-of-range pages", () => {
    const items = Array.from({ length: 12 }, (_, i) => i + 1);
    const p1 = paginate(items, 1);
    expect(p1.items).toEqual([1, 2, 3, 4, 5]);
    expect(p1.totalPages).toBe(3);
    expect(p1.start).toBe(1);
    expect(p1.end).toBe(5);
    const p3 = paginate(items, 3);
    expect(p3.items).toEqual([11, 12]);
    expect(p3.start).toBe(11);
    expect(p3.end).toBe(12);
    expect(paginate(items, 99).page).toBe(3);
    expect(paginate(items, 0).page).toBe(1);
    const empty = paginate([], 1);
    expect(empty.totalPages).toBe(1);
    expect(empty.start).toBe(0);
    expect(empty.end).toBe(0);
  });
});

describe("pagination — scan result pages", () => {
  it("page 1 shows the first 5, page 2 the next 5, page 3 the last 2, with counts", async () => {
    const pairs = Array.from({ length: 12 }, (_, i) => pair(i + 1));
    const svc = new ScannerService(openTestDatabase(), fakeMarket(pairs));
    const result = await svc.runScan("all", F24);
    expect(result.passed).toBe(12);
    expect(result.discovered).toBe(12);

    const page1 = formatScanText(result, DEFAULT_SCANNER_CONFIG, { page: 1 });
    expect(page1).toContain("Showing 1–5 of 12 tokens");
    expect(page1).toContain("Page 1 of 3");
    expect(page1).toContain("12 passed filters of 12 pairs scanned");
    expect(page1).toContain("Last updated");
    for (const s of ["T1", "T2", "T3", "T4", "T5"]) expect(page1).toContain(s);
    expect(page1).not.toContain("T6");

    const page2 = formatScanText(result, DEFAULT_SCANNER_CONFIG, { page: 2 });
    expect(page2).toContain("Showing 6–10 of 12 tokens");
    expect(page2).toContain("Page 2 of 3");
    for (const s of ["T6", "T7", "T8", "T9", "T10"]) expect(page2).toContain(s);
    expect(page2).not.toContain("T5");

    const page3 = formatScanText(result, DEFAULT_SCANNER_CONFIG, { page: 3 });
    expect(page3).toContain("Showing 11–12 of 12 tokens");
    expect(page3).toContain("Page 3 of 3");
    expect(page3).toContain("T11");
    expect(page3).toContain("T12");
  });

  it("page turns reuse the cached set and never re-fetch", async () => {
    const pairs = Array.from({ length: 12 }, (_, i) => pair(i + 1));
    const market = fakeMarket(pairs);
    const svc = new ScannerService(openTestDatabase(), market);
    const first = await svc.runScan("all", F24);
    expect(first.fromCache).toBe(false);
    const callsAfterFirst = market.calls;
    const second = await svc.runScan("all", F24);
    expect(second.fromCache).toBe(true);
    expect(market.calls).toBe(callsAfterFirst);
    expect(second.results.map((r) => r.pair.symbol)).toEqual(
      first.results.map((r) => r.pair.symbol),
    );
  });

  it("a forced scan bypasses the cache and re-fetches", async () => {
    const pairs = Array.from({ length: 3 }, (_, i) => pair(i + 1));
    const market = fakeMarket(pairs);
    const svc = new ScannerService(openTestDatabase(), market);
    await svc.runScan("all", F24);
    const calls = market.calls;
    const forced = await svc.runScan("all", F24, { force: true });
    expect(forced.fromCache).toBe(false);
    expect(market.calls).toBeGreaterThan(calls);
  });
});

describe("pagination — ordering", () => {
  it("sorts by 10-layer score, best first", async () => {
    const weak = pair(1, { symbol: "WEAK", liquidityUsd: 9_000, volumeUsd24h: 45_000, buys24h: 12, sells24h: 30, priceChangeH1: -5 });
    const strong = pair(2, { symbol: "STRONG", liquidityUsd: 500_000, volumeUsd24h: 5_000_000, buys24h: 5000, sells24h: 1000, priceChangeH1: 25 });
    const mid = pair(3, { symbol: "MID", liquidityUsd: 60_000, volumeUsd24h: 300_000, buys24h: 200, sells24h: 300, priceChangeH1: 2, priceChangeH24: 10 });
    expect(scoreToken(strong, null).score).toBeGreaterThan(scoreToken(mid, null).score);
    expect(scoreToken(mid, null).score).toBeGreaterThan(scoreToken(weak, null).score);
    const svc = new ScannerService(openTestDatabase(), fakeMarket([weak, strong, mid]));
    const result = await svc.runScan("all", F24);
    expect(result.results.map((r) => r.pair.symbol)).toEqual(["STRONG", "MID", "WEAK"]);
    expect(result.results[0]?.score).toBeGreaterThan(result.results[2]?.score ?? 0);
  });

  it("ties break newest first for New Pairs", async () => {
    // Identical market stats, both inside the same age bucket (1–6h → 2 pts),
    // so the 10-layer scores tie and pairCreatedAt decides.
    const older = pair(1, { symbol: "OLDER", pairCreatedAt: now - 3 * 3_600_000 });
    const newer = pair(2, { symbol: "NEWER", pairCreatedAt: now - 90 * 60_000 });
    expect(scoreToken(older, null).score).toBe(scoreToken(newer, null).score);
    const svc = new ScannerService(openTestDatabase(), fakeMarket([older, newer]));
    const result = await svc.runScan("new", F24);
    expect(result.results.map((r) => r.pair.symbol)).toEqual(["NEWER", "OLDER"]);
  });

  it("New Pairs comes from the newest-first profiles feed", async () => {
    const old = pair(1, { symbol: "OLD", pairCreatedAt: now - 20 * 3_600_000 });
    const fresh = pair(2, { symbol: "FRESH", pairCreatedAt: now - 30 * 60_000 });
    const svc = new ScannerService(openTestDatabase(), fakeMarket([old, fresh]));
    const result = await svc.runScan("new", F24);
    expect(result.passed).toBe(2);
    // Both are new within 24h; the fresher one is in the pool at the top
    // of the feed order (profiles are newest first).
    expect(result.results.map((r) => r.pair.symbol)).toContain("FRESH");
  });
});

describe("pagination — trending count line", () => {
  it("four passing tokens show 'Showing 1–4 of 4' — that is all that passed", async () => {
    const pairs = Array.from({ length: 4 }, (_, i) => pair(i + 1));
    const svc = new ScannerService(openTestDatabase(), fakeMarket(pairs));
    const result = await svc.runScan("trending", F24);
    expect(result.passed).toBe(4);
    const text = formatScanText(result, DEFAULT_SCANNER_CONFIG, { page: 1 });
    expect(text).toContain("Showing 1–4 of 4 tokens");
    expect(text).toContain("Page 1 of 1");
    expect(text).toContain("4 passed filters of 4 pairs scanned");
  });

  it("an empty scan says 0 passed and how many were seen", async () => {
    const svc = new ScannerService(openTestDatabase(), fakeMarket([]));
    const result = await svc.runScan("all", F24);
    const text = formatScanText(result, DEFAULT_SCANNER_CONFIG, { page: 1 });
    expect(text).toContain("0 passed filters of 0 pairs scanned");
    expect(text).toContain("No tokens passed the filters");
  });
});
