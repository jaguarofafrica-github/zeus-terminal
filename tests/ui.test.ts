import { describe, expect, it } from "vitest";
import { MAIN_MENU_TEXT, mainMenuKeyboard, mainMenuTextFor, navKeyboard, withNav } from "../src/telegram/mainMenu.js";
import { SPL_TOKEN_PROGRAM } from "../src/providers/rpc.js";
import { fmtChange, fmtPnlUsd, fmtPrice, fmtUsdShort, scoreStars } from "../src/utils/format.js";
import { formatScanText, DEFAULT_SCANNER_CONFIG, type ScanResult } from "../src/scanner/index.js";
import { formatPreviewText, type TokenPreview } from "../src/analysis/index.js";
import { formatHistoryText, formatPortfolioText, formatPositionsText } from "../src/services/index.js";
import { InlineKeyboard } from "grammy";

function scanResult(): ScanResult {
  const now = Date.now();
  return {
    kind: "all",
    filters: { chain: "solana", timeframe: "24h", dexSource: "all" },
    scannedAt: now,
    discovered: 12,
    totalCandidates: 12,
    passed: 1,
    fromCache: false,
    sourceNote: "Source: DexScreener latest profiles + top boosted (Solana only). Boosted tokens are promoted listings, not endorsements.",
    results: [
      {
        pair: {
          mintAddress: "Mint1111111111111111111111111111111111111111",
          chainId: "solana",
          symbol: "TEST",
          name: "Test Token",
          priceUsd: 0.0002273,
          marketCapUsd: 226584,
          fdvUsd: 226584,
          liquidityUsd: 35223,
          volumeUsd24h: 2633236,
          buys24h: 5408,
          sells24h: 3596,
          priceChangeH1: 16.2,
          priceChangeH6: -10,
          priceChangeH24: -20,
          dexId: "pumpswap",
          pairAddress: "pair123",
          pairCreatedAt: now - 2 * 3_600_000,
        },
        categories: ["new", "trending"],
        passedFilters: true,
        filterReasons: [],
        ageHours: 2,
        buyPressurePct: 60,
        liquidityGrowthPct: null,
        score: 77,
      },
    ],
  };
}

function preview(): TokenPreview {
  return {
    mintAddress: "So11111111111111111111111111111111111111112",
    chainId: "solana",
    symbol: "TEST",
    name: "Test Token",
    priceUsd: 0.0002273,
    marketCapUsd: 226584,
    fdvUsd: 226584,
    liquidityUsd: 35223,
    volumeUsd24h: 2633236,
    volumeUsdH1: 120000,
    volumeUsdH6: 800000,
    buys24h: 5408,
    sells24h: 3596,
    buysH1: 800,
    sellsH1: 500,
    buysH6: 3000,
    sellsH6: 2200,
    txns24h: 9004,
    buyRatioPct: 60,
    priceChangeH1: 16.2,
    priceChangeH6: -10,
    priceChangeH24: -20,
    dexId: "pumpswap",
    pairAddress: "pair123",
    ageMinutes: 120,
    marketAvailable: true,
    onChainAvailable: true,
    mintAuthority: null,
    freezeAuthority: null,
    supply: 996603553,
    top10SharePct: 21.8,
    largestHolderSharePct: 8.4,
    tokenProgram: SPL_TOKEN_PROGRAM,
    holderCount: null,
    largestAccounts: [
      { address: "Abc1111111111111111111111111111111111111111", amountUi: 83694500, sharePct: 8.4 },
    ],
    liquidityVsVolumeRatio: 74.8,
    fdvToMcapRatio: 1,
    verdict: "WATCH",
    score: {
      score: 77,
      reasons: ["Liquidity depth: $35,223 — thin (9/15 pts)"],
      warnings: ["24h volume is 74.8× liquidity — thin depth vs churn."],
      factors: [
        { layer: 1, name: "Liquidity depth", maxPoints: 15, points: 9, detail: "$35,223 — thin" },
        { layer: 2, name: "Volume 24h", maxPoints: 15, points: 15, detail: "$2,633,236" },
        { layer: 3, name: "Buy / sell pressure", maxPoints: 10, points: 10, detail: "60% buys" },
        { layer: 4, name: "Activity", maxPoints: 10, points: 10, detail: "9,004 txns in 24h" },
        { layer: 5, name: "Momentum", maxPoints: 10, points: 5, detail: "24h -20.0% • 6h -10.0% • 1h +16.2%" },
        { layer: 6, name: "Age", maxPoints: 5, points: 2, detail: "2.0h — very new" },
        { layer: 7, name: "Holder distribution", maxPoints: 10, points: 8, detail: "Top-10 holders: 21.8% of supply" },
        { layer: 8, name: "Liquidity stability", maxPoints: 10, points: 3, detail: "24h vol is 74.8× liquidity — thin vs churn" },
        { layer: 9, name: "Security", maxPoints: 10, points: 10, detail: "no mint authority, no freeze authority" },
        { layer: 10, name: "Market structure", maxPoints: 5, points: 5, detail: "MCAP $226,584 in range" },
      ],
      verdict: "WATCH",
    },
    fetchedAt: new Date().toISOString(),
  };
}

describe("Zeus UI formatting — compact numbers", () => {
  it("shortens USD: $226.5K / $2.63M", () => {
    expect(fmtUsdShort(226584)).toBe("$226.6K");
    expect(fmtUsdShort(2633236)).toBe("$2.63M");
    expect(fmtUsdShort(null)).toBe("—");
  });

  it("formats meme prices without a digit wall", () => {
    expect(fmtPrice(0.0002273)).toBe("$0.000227");
    expect(fmtPrice(1.23456)).toBe("$1.2346");
  });

  it("colours changes and PnL", () => {
    expect(fmtChange(16.2)).toContain("🟢");
    expect(fmtChange(-8.1)).toContain("🔴");
    expect(fmtPnlUsd(12.34)).toContain("🟢");
    expect(fmtPnlUsd(-4.56)).toContain("🔴");
  });

  it("turns scores into stars", () => {
    expect(scoreStars(97)).toBe("⭐⭐⭐⭐⭐");
    expect(scoreStars(50)).toBe("⭐⭐⭐☆☆");
  });
});

describe("Zeus UI — main menu", () => {
  it("is a short welcome card, not a wall of text", () => {
    expect(MAIN_MENU_TEXT).toContain("ZEUS TERMINAL");
    expect(MAIN_MENU_TEXT).toContain("Paper Trading: ON");
    expect(MAIN_MENU_TEXT).toContain("Live Trading is DISABLED");
    expect(MAIN_MENU_TEXT.split("\n").length).toBeLessThanOrEqual(18);
    for (const item of ["Buy", "Sell", "Token Scanner", "Portfolio", "Open Positions", "Wallet Tracker", "Trade History"]) {
      expect(MAIN_MENU_TEXT).toContain(item);
    }
  });

  it("every keyboard has Back and Main Menu", () => {
    const nav = JSON.stringify(navKeyboard().inline_keyboard);
    expect(nav).toContain("nav:back");
    expect(nav).toContain("menu:main");
    const kb = withNav(new InlineKeyboard().text("X", "x"));
    const raw = JSON.stringify(kb.inline_keyboard);
    expect(raw).toContain("⬅️ Back");
    expect(raw).toContain("🏠 Main Menu");
  });

  it("main menu buttons keep the same callback data", () => {
    const raw = JSON.stringify(mainMenuKeyboard().inline_keyboard);
    for (const cb of ["menu:buy", "menu:sell", "menu:scanner", "menu:new-pairs", "menu:trending", "menu:portfolio", "menu:positions", "menu:history", "menu:scanner-settings"]) {
      expect(raw).toContain(cb);
    }
  });
});

describe("Zeus UI — scanner list", () => {
  it("renders one token per spaced block, top 5 only", () => {
    const text = formatScanText(scanResult(), DEFAULT_SCANNER_CONFIG);
    expect(text).toContain("TOKEN SCANNER");
    expect(text).toContain("TEST");
    expect(text).toContain("$0.000227");
    expect(text).toContain("$226.6K");
    expect(text).toContain("$2.63M");
    expect(text).toContain("🟢 +16.2%");
    expect(text).toContain("━━━━━━━━━━━━━━━━━━");
    expect(text).toContain("Boosted tokens are promoted");
    // One block per token, separated by blank lines — not one cramped line.
    expect(text).not.toMatch(/TEST — \$0\.000227 • mcap/);
  });
});

describe("Zeus UI — token preview", () => {
  it("has separate Market / Security / Score sections", () => {
    const text = formatPreviewText(preview());
    expect(text).toContain("ZEUS TERMINAL");
    expect(text).toContain("📈 MARKET");
    expect(text).toContain("🔒 SECURITY");
    expect(text).toContain("SCORE: 77/100");
    expect(text).toContain("⭐⭐⭐⭐☆");
    expect(text).toContain("Mint authority:");
    expect(text).toContain("None ✅");
    expect(text).toContain("analytical only");
  });

  it("Phase 4: shows momentum/activity, 10-layer breakdown, program and holders", () => {
    const text = formatPreviewText(preview());
    expect(text).toContain("📊 MOMENTUM & ACTIVITY");
    expect(text).toContain("Why this score:");
    expect(text).toContain("1. Liquidity depth");
    expect(text).toContain("10. Market structure");
    expect(text).toContain("Token program: SPL Token ✅");
    expect(text).toContain("Largest holder:");
    expect(text).toContain("8.4%");
    expect(text).toContain("Holder count: UNKNOWN");
    expect(text).toContain("not necessarily unique holders");
    expect(text).toContain("WATCH");
    expect(text).toContain("⚠️ WARNINGS");
    expect(text).toContain("thin depth vs churn");
  });

  it("main menu shows a Developer Mode badge only when it is ON", () => {
    expect(mainMenuTextFor(false)).toBe(MAIN_MENU_TEXT);
    expect(mainMenuTextFor(false)).not.toContain("Developer Mode: ON");
    expect(mainMenuTextFor(true)).toContain("🛠️ Developer Mode: ON");
    expect(mainMenuTextFor(true)).toContain("ZEUS TERMINAL");
  });
});

describe("Zeus UI — portfolio / positions / history", () => {
  const portfolio = {
    portfolio: {
      balance: { sol: 10, usdt: 1000 },
      cashUsd: 2500,
      positionsValueUsd: 120,
      totalValueUsd: 2620,
      unrealisedPnlUsd: 12.5,
      realisedPnlUsd: -4.5,
      positions: [
        {
          mint_address: "So11111111111111111111111111111111111111112",
          symbol: "TEST",
          quantity: 1000,
          avg_entry_price: 0.001,
          currentPriceUsd: 0.0012,
          unrealisedPnlUsd: 0.2,
          pnlPct: 20,
        },
      ],
    },
    sol: { priceUsd: 150, live: true },
  } as never;

  it("portfolio is a card with coloured PnL, one position per block", () => {
    const text = formatPortfolioText(portfolio);
    expect(text).toContain("💼 PORTFOLIO");
    expect(text).toContain("🟢 +$12.50");
    expect(text).toContain("🔴 -$4.50");
    expect(text).toContain("TEST");
    expect(text).toContain("━━━━━━━━━━━━━━━━━━");
  });

  it("positions and history use the same card style", () => {
    const posText = formatPositionsText([
      { symbol: "TEST", mint_address: "So11111111111111111111111111111111111111112", quantity: 1000, avg_entry_price: 0.001, funding_currency: "SOL" },
    ] as never);
    expect(posText).toContain("OPEN POSITIONS");
    expect(posText).toContain("TEST");
    const histText = formatHistoryText([
      { side: "buy", quantity: 1000, price: 0.001, amount: 1, funding_currency: "SOL", fee: 0.01, realised_pnl_usd: 0 },
      { side: "sell", quantity: 500, price: 0.0012, amount: 0.6, funding_currency: "SOL", fee: 0.01, realised_pnl_usd: 0.1 },
    ] as never);
    expect(histText).toContain("TRADE HISTORY");
    expect(histText).toContain("BUY");
    expect(histText).toContain("SELL");
    expect(histText).toContain("🟢 +$0.10");
  });
});
