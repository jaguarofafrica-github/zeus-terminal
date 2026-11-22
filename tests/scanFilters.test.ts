import { describe, expect, it } from "vitest";
import { openTestDatabase } from "../src/db/index.js";
import { PaperTradingEngine } from "../src/trading/paperEngine.js";
import { PaperTradingService } from "../src/services/index.js";
import {
  ScannerService,
  DEFAULT_SCANNER_CONFIG,
  formatScanFiltersText,
  passesFilters,
} from "../src/scanner/index.js";
import {
  DEFAULT_SCAN_FILTERS,
  NOT_A_CHAIN_MESSAGE,
  isScanChain,
  resolveSource,
  sourcesForChain,
  windowThresholds,
  type ScanFilters,
} from "../src/scanner/filters.js";
import { buildTokenPreview, formatPreviewText } from "../src/analysis/index.js";
import type { PairInfo, TokenDiscoveryProvider } from "../src/providers/dexscreener.js";

const now = Date.now();
const USER = "7092747764";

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

function fakeMarket(
  pairs: PairInfo[],
  profilesByChain: Record<string, string[]> = {},
  boostedByChain: Record<string, string[]> = {},
): TokenDiscoveryProvider & { calls: number } {
  const byKey = new Map(pairs.map((p) => [`${p.chainId}:${p.mintAddress}`, p]));
  const byMint = new Map(pairs.map((p) => [p.mintAddress, p]));
  const m = {
    calls: 0,
    getPairByMint: async (mint: string) => byMint.get(mint) ?? null,
    getPairByMintOnChain: async (chain: string, mint: string) => {
      m.calls += 1;
      return byKey.get(`${chain}:${mint}`) ?? null;
    },
    getSolPriceUsd: async () => 150,
    getLatestTokenProfiles: async (chain = "solana") =>
      (profilesByChain[chain] ?? []).map((tokenAddress) => ({ tokenAddress, chainId: chain })),
    getTopBoostedTokens: async (chain = "solana") =>
      (boostedByChain[chain] ?? []).map((tokenAddress) => ({ tokenAddress, chainId: chain })),
  };
  return m;
}

function userId(db: ReturnType<typeof openTestDatabase>): number {
  return new PaperTradingEngine(db).ensureUser(USER);
}

describe("scan filters — chain and source catalogues", () => {
  it("offers the six chains, and Robinhood is not one of them", () => {
    expect(isScanChain("solana")).toBe(true);
    expect(isScanChain("bsc")).toBe(true);
    expect(isScanChain("ton")).toBe(true);
    expect(isScanChain("robinhood")).toBe(false);
    expect(NOT_A_CHAIN_MESSAGE).toMatch(/not a blockchain/i);
  });

  it("offers Pump.fun / PumpSwap / Raydium on Solana and the right DEX per chain", () => {
    expect(sourcesForChain("solana").map((s) => s.id)).toEqual(["all", "pumpfun", "pumpswap", "raydium"]);
    expect(sourcesForChain("bsc").map((s) => s.id)).toEqual(["all", "pancakeswap"]);
    expect(sourcesForChain("ethereum").map((s) => s.id)).toEqual(["all", "uniswap"]);
    expect(sourcesForChain("base").map((s) => s.id)).toEqual(["all", "uniswap", "aerodrome"]);
    expect(sourcesForChain("arbitrum").map((s) => s.id)).toEqual(["all", "uniswap", "camelot"]);
    expect(sourcesForChain("ton").map((s) => s.id)).toEqual(["all", "dedust", "stonfi"]);
  });

  it("resets a source that does not exist on the new chain to All", () => {
    expect(resolveSource("bsc", "raydium")).toBe("all");
    expect(resolveSource("solana", "raydium")).toBe("raydium");
    expect(resolveSource("ton", "pumpswap")).toBe("all");
  });

  it("scales the 1h window thresholds down, keeps 6h/24h at the defaults", () => {
    expect(windowThresholds("1h")).toEqual({ minVolumeUsd: 1000, minBuys: 5 });
    expect(windowThresholds("6h")).toEqual({ minVolumeUsd: 40_000, minBuys: 10 });
    expect(windowThresholds("24h")).toEqual({ minVolumeUsd: 40_000, minBuys: 10 });
  });
});

describe("scan filters — persistence", () => {
  it("defaults to Solana / 24h / All for a fresh user", () => {
    const db = openTestDatabase();
    const svc = new ScannerService(db, fakeMarket([], {}));
    expect(svc.getScanFilters(userId(db))).toEqual(DEFAULT_SCAN_FILTERS);
  });

  it("round-trips chain / timeframe / source, and resets the source on chain change", () => {
    const db = openTestDatabase();
    const svc = new ScannerService(db, fakeMarket([], {}));
    const uid = userId(db);
    const saved = svc.setScanFilters(uid, { chain: "solana", timeframe: "1h", dexSource: "raydium" });
    expect(saved).toEqual({ chain: "solana", timeframe: "1h", dexSource: "raydium" });
    expect(svc.getScanFilters(uid)).toEqual(saved);
    // Switching to BSC drops Raydium — it does not exist there.
    const moved = svc.setScanFilters(uid, { chain: "bsc" });
    expect(moved).toEqual({ chain: "bsc", timeframe: "1h", dexSource: "all" });
    // A partial patch leaves the rest alone.
    expect(svc.setScanFilters(uid, { timeframe: "6h" })).toEqual({
      chain: "bsc",
      timeframe: "6h",
      dexSource: "all",
    });
  });

  it("rejects Robinhood as a chain with a plain message", () => {
    const db = openTestDatabase();
    const svc = new ScannerService(db, fakeMarket([], {}));
    expect(() => svc.setScanFilters(userId(db), { chain: "robinhood" as never })).toThrow(/not a blockchain/i);
    expect(() => svc.setScanFilters(userId(db), { timeframe: "7d" as never })).toThrow(/timeframe/i);
    // A rejected patch leaves the stored filters untouched.
    expect(svc.getScanFilters(userId(db))).toEqual(DEFAULT_SCAN_FILTERS);
  });

  it("the filter screen shows the current picks and the Robinhood note", () => {
    const text = formatScanFiltersText(DEFAULT_SCAN_FILTERS, "new");
    expect(text).toContain("NEW PAIRS — FILTERS");
    expect(text).toContain("Chain: Solana");
    expect(text).toContain("Timeframe: Past 24 hours");
    expect(text).toContain("Source: All");
    expect(text).toContain("Robinhood is not a blockchain");
  });
});

describe("scan filters — timeframe windows", () => {
  it("1h window checks h1 volume/buys, not 24h", () => {
    const quietHour = pair({ volumeUsdH1: 500, buysH1: 3 });
    expect(passesFilters(quietHour, DEFAULT_SCANNER_CONFIG, "1h").passed).toBe(false);
    expect(passesFilters(quietHour, DEFAULT_SCANNER_CONFIG, "24h").passed).toBe(true);
    const busyHour = pair({ volumeUsdH1: 5000, buysH1: 20 });
    expect(passesFilters(busyHour, DEFAULT_SCANNER_CONFIG, "1h").passed).toBe(true);
  });

  it("6h window checks h6 volume/buys", () => {
    const quiet6h = pair({ volumeUsdH6: 1000, buysH6: 2 });
    expect(passesFilters(quiet6h, DEFAULT_SCANNER_CONFIG, "6h").passed).toBe(false);
    expect(passesFilters(pair(), DEFAULT_SCANNER_CONFIG, "6h").passed).toBe(true);
  });

  it("a 2-hour-old pair is new in the 24h window but not in the 1h window", async () => {
    const p = pair();
    const market = fakeMarket([p], { solana: [p.mintAddress] });
    const db = openTestDatabase();
    const svc = new ScannerService(db, market);
    const f1h: ScanFilters = { chain: "solana", timeframe: "1h", dexSource: "all" };
    const f24h: ScanFilters = { chain: "solana", timeframe: "24h", dexSource: "all" };
    expect((await svc.runScan("new", f1h)).passed).toBe(0);
    expect((await svc.runScan("new", f24h)).passed).toBe(1);
  });
});

describe("scan filters — chain and DEX source", () => {
  it("a BSC scan sees BSC pairs only, and a Solana scan sees Solana pairs only", async () => {
    const bsc = pair({
      mintAddress: "0xBscToken000000000000000000000000000001",
      chainId: "bsc",
      symbol: "BSC1",
      dexId: "pancakeswap",
      pairAddress: "pair-bsc",
    });
    const sol = pair();
    const market = fakeMarket(
      [bsc, sol],
      { bsc: [bsc.mintAddress], solana: [sol.mintAddress] },
    );
    const db = openTestDatabase();
    const svc = new ScannerService(db, market);
    const bscScan = await svc.runScan("all", { chain: "bsc", timeframe: "24h", dexSource: "all" });
    expect(bscScan.passed).toBe(1);
    expect(bscScan.results[0]?.pair.symbol).toBe("BSC1");
    const solScan = await svc.runScan("all", { chain: "solana", timeframe: "24h", dexSource: "all" });
    expect(solScan.passed).toBe(1);
    expect(solScan.results[0]?.pair.symbol).toBe("TEST");
  });

  it("a DEX source filter keeps only pairs on that DEX", async () => {
    const pump = pair({ dexId: "pumpfun", pairAddress: "pair-pump", symbol: "PUMP" });
    const ray = pair({
      mintAddress: "Mint2222222222222222222222222222222222222222",
      dexId: "raydium",
      pairAddress: "pair-ray",
      symbol: "RAY",
    });
    const market = fakeMarket(
      [pump, ray],
      { solana: [pump.mintAddress, ray.mintAddress] },
    );
    const db = openTestDatabase();
    const svc = new ScannerService(db, market);
    const onlyPump = await svc.runScan("all", { chain: "solana", timeframe: "24h", dexSource: "pumpfun" });
    expect(onlyPump.passed).toBe(1);
    expect(onlyPump.results[0]?.pair.symbol).toBe("PUMP");
    const onlyRay = await svc.runScan("all", { chain: "solana", timeframe: "24h", dexSource: "raydium" });
    expect(onlyRay.passed).toBe(1);
    expect(onlyRay.results[0]?.pair.symbol).toBe("RAY");
  });
});

describe("non-Solana token preview — scan-only", () => {
  const bscMint = "0xBscToken000000000000000000000000000001";
  const bscPair = pair({
    mintAddress: bscMint,
    chainId: "bsc",
    symbol: "BSC1",
    dexId: "pancakeswap",
    pairAddress: "pair-bsc",
  });

  it("shows market data and the score, with security UNKNOWN and no SOL conversion", async () => {
    const market = fakeMarket([bscPair], { bsc: [bscMint] });
    const preview = await buildTokenPreview(bscMint, market, null, "bsc");
    expect(preview.chainId).toBe("bsc");
    expect(preview.symbol).toBe("BSC1");
    expect(preview.mintAuthority).toBe("UNKNOWN");
    expect(preview.freezeAuthority).toBe("UNKNOWN");
    expect(preview.supply).toBeNull();
    const text = formatPreviewText(preview);
    expect(text).toContain("Chain:      BSC");
    expect(text).toContain("On-chain checks (mint / freeze authority, supply,");
    expect(text).toContain("Solana-only for now — UNKNOWN here");
    expect(text).toContain("SCAN-ONLY — Paper trading is Solana-only for now");
    expect(text).toContain("This BSC token cannot be bought in Zeus yet");
    // USD only — no SOL conversion is invented for a BSC token.
    expect(text).not.toContain("≈");
    expect(text).not.toContain("SOL UNKNOWN");
  });

  it("a paper buy of a non-Solana token is blocked with a plain message", async () => {
    const db = openTestDatabase();
    const service = new PaperTradingService({
      db,
      market: fakeMarket([bscPair], { bsc: [bscMint] }),
      rpc: null,
      solPriceFallbackUsd: 150,
    });
    await expect(
      service.buyForTelegram({
        telegramId: USER,
        mintAddress: bscMint,
        chainId: "bsc",
        fundingCurrency: "SOL",
        fundingAmount: 0.5,
        idempotencyKey: "test-non-solana-buy",
      }),
    ).rejects.toThrow(/Paper trading is Solana-only for now/);
    // And no position was opened.
    expect(service.positionsForTelegram(USER)).toHaveLength(0);
  });
});
