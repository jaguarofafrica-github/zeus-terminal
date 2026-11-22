import { describe, expect, it } from "vitest";
import { openTestDatabase } from "../src/db/index.js";
import { PaperTradingEngine } from "../src/trading/paperEngine.js";
import { ResearchService } from "../src/services/research.js";
import {
  formatAlertsText,
  formatAthBoardText,
  formatFavoritesText,
  formatSameTickerText,
  formatSearchResultsText,
  formatWalletPortfolioText,
} from "../src/services/research.js";
import { buildTokenPreview, formatPreviewText, formatQuickPreviewText } from "../src/analysis/index.js";
import { ScannerService } from "../src/scanner/index.js";
import { DexScreenerProvider } from "../src/providers/dexscreener.js";
import type { PairInfo, TokenDiscoveryProvider } from "../src/providers/dexscreener.js";
import type { WalletPortfolioProvider } from "../src/providers/rpc.js";

const now = Date.now();
const USER = "7092747764";
const MINT = "Mint1111111111111111111111111111111111111111";
const MINT2 = "Mint2222222222222222222222222222222222222222";

function pair(over: Partial<PairInfo> = {}): PairInfo {
  return {
    mintAddress: MINT,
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
  opts: { searchResults?: PairInfo[]; profilesByChain?: Record<string, string[]> } = {},
): TokenDiscoveryProvider & { setPrice: (mint: string, price: number) => void } {
  const prices = new Map(pairs.map((p) => [`${p.chainId}:${p.mintAddress}`, p.priceUsd]));
  const byKey = new Map(pairs.map((p) => [`${p.chainId}:${p.mintAddress}`, p]));
  const byMint = new Map(pairs.map((p) => [p.mintAddress, p]));
  const m = {
    setPrice: (mint: string, price: number) => {
      prices.set(`solana:${mint}`, price);
    },
    getPairByMint: async (mint: string) => {
      const p = byMint.get(mint);
      if (!p) return null;
      const price = prices.get(`solana:${mint}`) ?? p.priceUsd;
      return { ...p, priceUsd: price };
    },
    getPairByMintOnChain: async (chain: string, mint: string) => {
      const p = byKey.get(`${chain}:${mint}`);
      if (!p) return null;
      const price = prices.get(`${chain}:${mint}`) ?? p.priceUsd;
      return { ...p, priceUsd: price };
    },
    getSolPriceUsd: async () => 150,
    getLatestTokenProfiles: async (chain = "solana") =>
      (opts.profilesByChain?.[chain] ?? []).map((tokenAddress) => ({ tokenAddress, chainId: chain })),
    getTopBoostedTokens: async () => [],
    searchPairs: async (_q: string) => opts.searchResults ?? [],
  };
  return m;
}

function research(
  db: ReturnType<typeof openTestDatabase>,
  market: TokenDiscoveryProvider,
  rpc: WalletPortfolioProvider | null = null,
): ResearchService {
  return new ResearchService({ db, market, engine: new PaperTradingEngine(db), rpc });
}

describe("quick vs full scan (Rick /z vs /x)", () => {
  it("quick scan has price/market/score/verdict/chart link, no factor list", async () => {
    const preview = await buildTokenPreview(MINT, fakeMarket([pair()]), null, "solana");
    const quick = formatQuickPreviewText(preview);
    expect(quick).toContain("QUICK SCAN");
    expect(quick).toContain("Price:");
    expect(quick).toContain("MCAP:");
    expect(quick).toContain("SCORE:");
    expect(quick).toContain("Chart: https://dexscreener.com/solana/pair123");
    expect(quick).not.toContain("Why this score");
    expect(quick).not.toContain("Liquidity depth:");
  });

  it("full scan has the chart link, deployer line, tax line and holder-insights note", async () => {
    const preview = await buildTokenPreview(MINT, fakeMarket([pair()]), null, "solana");
    const full = formatPreviewText(preview);
    expect(full).toContain("Chart: https://dexscreener.com/solana/pair123");
    expect(full).toContain("Deployer: UNKNOWN");
    expect(full).toContain("Buy/sell tax: none on Solana");
    expect(full).toContain("Fresh wallets / early buyers / linked wallets: UNKNOWN");
    expect(full).toContain("Why this score");
  });

  it("a BSC preview says honeypot/tax is UNKNOWN, never a pass", async () => {
    const bsc = pair({
      mintAddress: "0xBscToken000000000000000000000000000001",
      chainId: "bsc",
      symbol: "BSC1",
      dexId: "pancakeswap",
      pairAddress: "pair-bsc",
    });
    const preview = await buildTokenPreview(bsc.mintAddress, fakeMarket([bsc]), null, "bsc");
    const full = formatPreviewText(preview);
    expect(full).toContain("Buy/sell tax & honeypot: UNKNOWN");
    expect(full).toContain("Chart: https://dexscreener.com/bsc/pair-bsc");
  });
});

describe("DexScreener searchPairs (Rick /ds)", () => {
  it("parses the search endpoint: best liquidity first, one row per token, capped at 10", async () => {
    const fetchFn = (async (_url: string) => {
      const mk = (symbol: string, mint: string, liq: number, chain = "solana") => ({
        chainId: chain,
        dexId: "raydium",
        pairAddress: `pair-${mint}`,
        baseToken: { address: mint, name: `${symbol} Token`, symbol },
        priceUsd: "0.001",
        marketCap: 100_000,
        fdv: 100_000,
        liquidity: { usd: liq },
        volume: { h24: 10_000, h1: 100, h6: 1000 },
        txns: { h24: { buys: 10, sells: 5 }, h1: { buys: 1, sells: 1 }, h6: { buys: 5, sells: 2 } },
        priceChange: { h1: 1, h6: 2, h24: 3 },
        pairCreatedAt: now,
      });
      const pairs = [
        mk("DOGE", "MintA", 5000),
        mk("DOGE", "MintA", 9000), // same token, worse pair — deduped
        mk("DOGE2", "MintB", 8000),
        mk("DOGE", "0xEthDoge", 7000, "ethereum"),
      ];
      return {
        ok: true,
        json: async () => ({ pairs }),
      } as unknown as Response;
    }) as typeof fetch;
    const provider = new DexScreenerProvider(fetchFn);
    const results = await provider.searchPairs("doge");
    expect(results).toHaveLength(3);
    expect(results[0]?.mintAddress).toBe("MintA"); // highest liquidity
    expect(results[0]?.liquidityUsd).toBe(9000);
    expect(results.map((r) => r.chainId)).toContain("ethereum");
  });
});

describe("multi-token search + same ticker", () => {
  it("search returns the provider matches in order", async () => {
    const db = openTestDatabase();
    const results = [pair(), pair({ mintAddress: MINT2, symbol: "TEST2", liquidityUsd: 50_000 })];
    const svc = research(db, fakeMarket([pair()], { searchResults: results }));
    const found = await svc.searchTokens("test");
    expect(found).toHaveLength(2);
    expect(found[0]?.symbol).toBe("TEST");
  });

  it("search rejects an empty query with a plain message", async () => {
    const db = openTestDatabase();
    const svc = research(db, fakeMarket([]));
    await expect(svc.searchTokens("   ")).rejects.toThrow(/Type a name/i);
  });

  it("same-ticker lists lookalikes oldest first, excluding the token itself", async () => {
    const db = openTestDatabase();
    const og = pair({ mintAddress: "MintOG000000000000000000000000000000000001", symbol: "DOGE", pairCreatedAt: now - 30 * 24 * 3_600_000 });
    const copy = pair({ mintAddress: "MintCP000000000000000000000000000000000002", symbol: "DOGE", pairCreatedAt: now - 2 * 3_600_000 });
    const other = pair({ mintAddress: MINT2, symbol: "NOTDOGE" });
    const svc = research(db, fakeMarket([og, copy, other], { searchResults: [copy, og, other] }));
    const found = await svc.sameTicker("DOGE", "solana", MINT);
    expect(found).toHaveLength(2);
    expect(found[0]?.mintAddress).toBe(og.mintAddress); // oldest first
    expect(found[1]?.mintAddress).toBe(copy.mintAddress);
    const text = (await import("../src/services/research.js")).formatSameTickerText("DOGE", found, "solana");
    expect(text).toContain("likely original");
    expect(text).toContain("possible copycat");
  });
});

describe("favorites (Rick /f)", () => {
  it("add / list / remove / toggle, no duplicates", () => {
    const db = openTestDatabase();
    const svc = research(db, fakeMarket([]));
    expect(svc.isFavorite(USER, "solana", MINT)).toBe(false);
    expect(svc.toggleFavorite(USER, "solana", MINT, "TEST", "Test Token")).toBe(true);
    expect(svc.isFavorite(USER, "solana", MINT)).toBe(true);
    svc.addFavorite(USER, "solana", MINT, "TEST", "Test Token");
    expect(svc.listFavorites(USER)).toHaveLength(1);
    expect(svc.toggleFavorite(USER, "solana", MINT)).toBe(false);
    expect(svc.listFavorites(USER)).toHaveLength(0);
  });

  it("lists favorites with live prices", async () => {
    const db = openTestDatabase();
    const svc = research(db, fakeMarket([pair()]));
    svc.addFavorite(USER, "solana", MINT, "TEST", "Test Token");
    const withPrices = await svc.listFavoritesWithPrices(USER);
    expect(withPrices).toHaveLength(1);
    expect(withPrices[0]?.priceUsd).toBe(0.001);
    expect(withPrices[0]?.changeH24).toBe(60);
    const text = formatFavoritesText(withPrices);
    expect(text).toContain("⭐ FAVORITES");
    expect(text).toContain("TEST");
  });
});

describe("recent scans (Rick /last)", () => {
  it("returns the latest scan rows, one per token, newest first", async () => {
    const db = openTestDatabase();
    const svc = research(db, fakeMarket([pair()], { profilesByChain: { solana: [MINT] } }));
    // Populate scan_history through a real scan run.
    const scanner = new ScannerService(db, fakeMarket([pair()], { profilesByChain: { solana: [MINT] } }));
    await scanner.runScan("all", { chain: "solana", timeframe: "24h", dexSource: "all" });
    const rows = svc.recentScans(10);
    expect(rows.length).toBeGreaterThanOrEqual(1);
    expect(rows[0]?.mintAddress).toBe(MINT);
    expect(rows[0]?.chainId).toBe("solana");
    expect(svc.getRecentScanById(rows[0]!.id)?.mintAddress).toBe(MINT);
  });
});

describe("first-seen / ATH board (Rick /ga)", () => {
  it("ranks by gain from first-seen FDV to ATH, and the timeframe filter works", () => {
    const db = openTestDatabase();
    const svc = research(db, fakeMarket([]));
    svc.recordSeen(USER, "solana", MINT, "TEST", 100_000, 0.001);
    svc.recordSeen(USER, "solana", MINT, "TEST", 500_000, 0.005); // 5x ATH
    svc.recordSeen(USER, "solana", MINT2, "TEST2", 200_000, 0.002);
    svc.recordSeen(USER, "solana", MINT2, "TEST2", 400_000, 0.004); // 2x ATH
    const board = svc.athBoard(USER, "all");
    expect(board).toHaveLength(2);
    expect(board[0]?.mintAddress).toBe(MINT);
    expect(board[0]?.gainX).toBeCloseTo(5);
    expect(board[1]?.gainX).toBeCloseTo(2);
    const text = formatAthBoardText(board, "all");
    expect(text).toContain("🏆 ATH BOARD");
    expect(text).toContain("5.0×");
    // Age the 5x token out of the 7d window — it drops out.
    db.prepare(`UPDATE token_first_seen SET first_seen_at = datetime('now', '-10 days') WHERE mint_address = ?`).run(MINT);
    const week = svc.athBoard(USER, "7d");
    expect(week).toHaveLength(1);
    expect(week[0]?.mintAddress).toBe(MINT2);
  });

  it("a lower FDV later does not lower the ATH", () => {
    const db = openTestDatabase();
    const svc = research(db, fakeMarket([]));
    svc.recordSeen(USER, "solana", MINT, "TEST", 500_000, 0.005);
    svc.recordSeen(USER, "solana", MINT, "TEST", 100_000, 0.001);
    const board = svc.athBoard(USER, "all");
    expect(board[0]?.athFdvUsd).toBe(500_000);
    expect(board[0]?.gainX).toBeCloseTo(1);
  });
});

describe("token alerts (TTF + Phanes)", () => {
  function alertMarket() {
    const p = pair();
    return fakeMarket([p]);
  }

  it("price-above fires once at the target and never again", async () => {
    const db = openTestDatabase();
    const market = alertMarket();
    const svc = research(db, market);
    svc.createAlert(USER, { chainId: "solana", mintAddress: MINT, symbol: "TEST", kind: "price_above", targetPriceUsd: 0.002 });
    // Below target: no fire.
    let notified: string[] = [];
    let summary = await svc.checkAlertsOnce(async (tid, text) => {
      notified.push(`${tid}:${text.slice(0, 20)}`);
    });
    expect(summary.fired).toBe(0);
    expect(notified).toHaveLength(0);
    // Above target: fires once.
    market.setPrice(MINT, 0.0025);
    summary = await svc.checkAlertsOnce(async (tid, text) => {
      notified.push(`${tid}:${text.slice(0, 20)}`);
    });
    expect(summary.fired).toBe(1);
    expect(summary.notified).toBe(1);
    expect(notified).toHaveLength(1);
    const alerts = svc.listAlerts(USER);
    expect(alerts[0]?.status).toBe("fired");
    expect(alerts[0]?.firedPriceUsd).toBeCloseTo(0.0025);
    // Second pass: already fired, never again.
    summary = await svc.checkAlertsOnce(async () => {
      notified.push("again");
    });
    expect(summary.fired).toBe(0);
    expect(notified).toHaveLength(1);
    const text = formatAlertsText(alerts);
    expect(text).toContain("🔔 TOKEN ALERTS");
    expect(text).toContain("Fired");
  });

  it("price-below and % move alerts evaluate correctly", async () => {
    const db = openTestDatabase();
    const market = alertMarket();
    const svc = research(db, market);
    svc.createAlert(USER, { chainId: "solana", mintAddress: MINT, symbol: "TEST", kind: "price_below", targetPriceUsd: 0.0005 });
    svc.createAlert(USER, { chainId: "solana", mintAddress: MINT2, symbol: "TEST2", kind: "pct_move", basePriceUsd: 0.001, pct: 20 });
    // MINT2 has no pair in this market — its alert is skipped, never guessed.
    market.setPrice(MINT, 0.0004);
    const summary = await svc.checkAlertsOnce(async () => {});
    expect(summary.fired).toBe(1); // only the price-below one
    const alerts = svc.listAlerts(USER);
    expect(alerts.find((a) => a.kind === "price_below")?.status).toBe("fired");
    expect(alerts.find((a) => a.kind === "pct_move")?.status).toBe("active");
  });

  it("an ATH alert fires when the price beats the stored ATH", async () => {
    const db = openTestDatabase();
    const market = alertMarket();
    const svc = research(db, market);
    svc.recordSeen(USER, "solana", MINT, "TEST", 500_000, 0.001);
    svc.createAlert(USER, { chainId: "solana", mintAddress: MINT, symbol: "TEST", kind: "ath", basePriceUsd: 0.001 });
    // Same price as the ATH: no fire (must beat it).
    let summary = await svc.checkAlertsOnce(async () => {});
    expect(summary.fired).toBe(0);
    market.setPrice(MINT, 0.0015);
    summary = await svc.checkAlertsOnce(async () => {});
    expect(summary.fired).toBe(1);
  });

  it("cancelled alerts never fire, and invalid alerts are rejected", async () => {
    const db = openTestDatabase();
    const market = alertMarket();
    const svc = research(db, market);
    const a = svc.createAlert(USER, { chainId: "solana", mintAddress: MINT, symbol: "TEST", kind: "price_above", targetPriceUsd: 0.0001 });
    expect(svc.cancelAlert(USER, a.id)).toBe(true);
    const summary = await svc.checkAlertsOnce(async () => {});
    expect(summary.fired).toBe(0);
    expect(() =>
      svc.createAlert(USER, { chainId: "solana", mintAddress: MINT, kind: "price_above", targetPriceUsd: 0 }),
    ).toThrow(/greater than 0/);
    expect(() =>
      svc.createAlert(USER, { chainId: "solana", mintAddress: MINT, kind: "pct_move", basePriceUsd: 0.001, pct: 0 }),
    ).toThrow(/between 0% and 1000%/);
  });
});

describe("wallet portfolio view (TTF)", () => {
  const WALLET = "So11111111111111111111111111111111111111112";

  it("values holdings live and totals in USDT + SOL", async () => {
    const db = openTestDatabase();
    const rpc: WalletPortfolioProvider = {
      getTokenAccountsByOwner: async () => [
        { mint: MINT, amountUi: 1000, decimals: 6 },
        { mint: MINT2, amountUi: 5, decimals: 9 },
      ],
      getSolBalance: async () => 2,
    };
    const market = fakeMarket([
      pair({ priceUsd: 0.01 }),
      pair({ mintAddress: MINT2, symbol: "TEST2", priceUsd: 2 }),
    ]);
    const svc = research(db, market, rpc);
    const portfolio = await svc.getWalletPortfolio(WALLET);
    expect(portfolio.solBalance).toBe(2);
    expect(portfolio.totalHoldings).toBe(2);
    // 2 SOL × $150 = $300 + 1000 × $0.01 = $10 + 5 × $2 = $10 → $320
    expect(portfolio.totalUsd).toBeCloseTo(320);
    expect(portfolio.holdings[0]?.symbol).toBe("TEST"); // $10 = TEST2 $10 — tie, stable order by value then amount
    const text = formatWalletPortfolioText(portfolio);
    expect(text).toContain("👛 WALLET PORTFOLIO");
    expect(text).toContain("No private");
    expect(text).toContain("Total value: $320.00");
  });

  it("rejects an invalid wallet address with a plain message", async () => {
    const db = openTestDatabase();
    const rpc: WalletPortfolioProvider = {
      getTokenAccountsByOwner: async () => [],
      getSolBalance: async () => null,
    };
    const svc = research(db, fakeMarket([]), rpc);
    await expect(svc.getWalletPortfolio("not-an-address")).rejects.toThrow(/Solana wallet address/);
  });

  it("a token with no pair is listed at —, never at a guessed price", async () => {
    const db = openTestDatabase();
    const rpc: WalletPortfolioProvider = {
      getTokenAccountsByOwner: async () => [{ mint: MINT, amountUi: 100, decimals: 6 }],
      getSolBalance: async () => 0,
    };
    const svc = research(db, fakeMarket([]), rpc);
    const portfolio = await svc.getWalletPortfolio(WALLET);
    expect(portfolio.holdings[0]?.priceUsd).toBeNull();
    expect(portfolio.holdings[0]?.valueUsd).toBeNull();
    const text = formatWalletPortfolioText(portfolio);
    expect(text).toContain("no pair found");
  });
});

describe("research formatters", () => {
  it("search results and alerts screens render their headers", () => {
    expect(formatSearchResultsText("doge", [pair()])).toContain('🔍 SEARCH  —  "doge"');
    expect(formatSearchResultsText("zzz", [])).toContain("No tokens matched");
    expect(formatAlertsText([])).toContain("No alerts yet");
  });
});
