import { describe, expect, it } from "vitest";
import {
  fmtPnlDual,
  fmtQty,
  fmtSolAmount,
  fmtSolWithUsd,
  fmtUsdExact,
  fmtUsdWithSol,
  solToUsd,
  usdToSol,
} from "../src/utils/format.js";
import { formatPreviewText, type TokenPreview } from "../src/analysis/index.js";
import {
  formatBuyReceiptText,
  formatHistoryText,
  formatPortfolioText,
  formatPositionsText,
  formatSellReceiptText,
} from "../src/services/index.js";
import { SPL_TOKEN_PROGRAM } from "../src/providers/rpc.js";

const RATE = 150; // $150 per SOL in fixtures — a test value, never a production rate.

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
    largestAccounts: [],
    liquidityVsVolumeRatio: 74.8,
    fdvToMcapRatio: 1,
    verdict: "WATCH",
    score: {
      score: 77,
      reasons: ["Liquidity depth: $35,223 — thin (9/15 pts)"],
      warnings: [],
      factors: [],
      verdict: "WATCH",
    },
    fetchedAt: new Date().toISOString(),
    solPriceUsd: RATE,
  };
}

describe("dual currency — SOL ↔ USDT conversion", () => {
  it("converts both ways at the live rate", () => {
    expect(solToUsd(1, RATE)).toBe(150);
    expect(solToUsd(0.5, RATE)).toBe(75);
    expect(usdToSol(150, RATE)).toBe(1);
    expect(usdToSol(75, RATE)).toBe(0.5);
  });

  it("returns null — never a guessed rate — when the rate is missing", () => {
    expect(solToUsd(1, null)).toBeNull();
    expect(usdToSol(150, null)).toBeNull();
    expect(solToUsd(1, undefined)).toBeNull();
    expect(usdToSol(150, 0)).toBeNull();
    expect(usdToSol(150, -5)).toBeNull();
  });

  it("formats SOL amounts without a digit wall", () => {
    expect(fmtSolAmount(1.5)).toBe("1.5000 SOL");
    expect(fmtSolAmount(0.00000151)).toBe("0.00000151 SOL");
    expect(fmtSolAmount(null)).toBe("—");
  });

  it("formats exact USD and quantities", () => {
    expect(fmtUsdExact(150)).toBe("$150.00");
    expect(fmtUsdExact(1234.5)).toBe("$1,234.50");
    expect(fmtQty(149550)).toBe("149,550");
    expect(fmtQty(0.0001)).toBe("0.0001");
  });

  it("pairs USD with SOL, or UNKNOWN when the rate is missing", () => {
    expect(fmtUsdWithSol(150, RATE)).toBe("$150.00 (≈1.0000 SOL)");
    expect(fmtUsdWithSol(150, null)).toBe("$150.00 (SOL UNKNOWN)");
    expect(fmtSolWithUsd(1, RATE)).toBe("1.0000 SOL (≈$150.00)");
    expect(fmtSolWithUsd(1, null)).toBe("1.0000 SOL (USDT UNKNOWN)");
  });

  it("pairs PnL in USDT and SOL", () => {
    expect(fmtPnlDual(12.5, RATE)).toContain("🟢 +$12.50");
    expect(fmtPnlDual(12.5, RATE)).toContain("0.0833 SOL");
    expect(fmtPnlDual(-4.5, RATE)).toContain("🔴 -$4.50");
    expect(fmtPnlDual(12.5, null)).toBe("🟢 +$12.50 (SOL UNKNOWN)");
  });
});

describe("dual currency — token preview", () => {
  it("shows the price in USD and SOL", () => {
    const text = formatPreviewText(preview());
    expect(text).toContain("Price:");
    expect(text).toContain("$0.000227");
    // 0.0002273 / 150 = 0.0000015153 SOL
    expect(text).toContain("0.00000152 SOL");
    expect(text).toContain("SOL:        $150.00  (live)");
  });

  it("shows UNKNOWN for the SOL side when the rate is missing", () => {
    const p = preview();
    p.solPriceUsd = null;
    const text = formatPreviewText(p);
    expect(text).toContain("$0.000227");
    expect(text).toContain("SOL UNKNOWN");
    expect(text).toContain("SOL:        UNKNOWN");
    expect(text).not.toContain("0.00000152 SOL");
  });
});

describe("dual currency — buy receipt", () => {
  const receipt = {
    symbol: "TEST",
    quantity: 1000,
    effectivePriceUsd: 0.15,
    fundingAmount: 1,
    fundingCurrency: "SOL" as const,
    feeFunding: 0.003,
    feeUsd: 0.45,
    usdValue: 149.55,
    positionQuantity: 1000,
    avgEntryPriceUsd: 0.15,
    remainingBalance: { sol: 9, usdt: 1000 },
    solLivePriceUsd: RATE,
  };

  it("shows cost, fee and holding in SOL and USDT for a SOL-funded buy", () => {
    const text = formatBuyReceiptText(receipt);
    expect(text).toContain("Bought: 1,000 TEST");
    expect(text).toContain("Price:  $0.1500");
    expect(text).toContain("Cost:   1.0000 SOL (≈$150.00)");
    expect(text).toContain("Fee:    0.003000 SOL (≈$0.45)");
    expect(text).toContain("Value received: $149.55 (≈0.9970 SOL)");
    expect(text).toContain("Holding: 1,000 TEST");
    expect(text).toContain("$150.00 (≈1.0000 SOL)");
    expect(text).toContain("Balance: 9.0000 SOL (≈$1,350.00)");
    expect(text).toContain("1,000.00 USDT (≈6.6667 SOL)");
  });

  it("shows cost and fee in USDT and SOL for a USDT-funded buy", () => {
    const text = formatBuyReceiptText({
      ...receipt,
      fundingAmount: 150,
      fundingCurrency: "USDT" as const,
      feeFunding: 0.45,
      feeUsd: 0.45,
    });
    expect(text).toContain("Cost:   $150.00 (≈1.0000 SOL)");
    expect(text).toContain("Fee:    $0.45 (≈0.003000 SOL)");
  });

  it("shows UNKNOWN for the converted side when the rate is missing", () => {
    const text = formatBuyReceiptText({ ...receipt, solLivePriceUsd: null });
    expect(text).toContain("Cost:   1.0000 SOL (USDT UNKNOWN)");
    expect(text).toContain("Value received: $149.55 (SOL UNKNOWN)");
    expect(text).toContain("SOL: UNKNOWN");
  });
});

describe("dual currency — sell receipt", () => {
  it("shows proceeds, fee and PnL in SOL and USDT", () => {
    const text = formatSellReceiptText({
      symbol: "TEST",
      quantitySold: 500,
      effectivePriceUsd: 0.18,
      proceedsFunding: 0.6,
      fundingCurrency: "SOL",
      feeFunding: 0.0018,
      feeUsd: 0.27,
      realisedPnlUsd: 15,
      remainingQuantity: 500,
      closed: false,
      remainingBalance: { sol: 9.6, usdt: 1000 },
      solLivePriceUsd: RATE,
    });
    expect(text).toContain("Sold: 500 TEST");
    expect(text).toContain("Received: 0.6000 SOL (≈$90.00)");
    expect(text).toContain("Fee:      0.001800 SOL (≈$0.27)");
    expect(text).toContain("Realised PnL: 🟢 +$15.00 (≈+0.1000 SOL)");
    expect(text).toContain("Remaining: 500 TEST  ($90.00 (≈0.6000 SOL))");
  });

  it("shows UNKNOWN when the rate is missing", () => {
    const text = formatSellReceiptText({
      symbol: "TEST",
      quantitySold: 500,
      effectivePriceUsd: 0.18,
      proceedsFunding: 0.6,
      fundingCurrency: "SOL",
      feeFunding: 0.0018,
      feeUsd: 0.27,
      realisedPnlUsd: 15,
      remainingQuantity: 0,
      closed: true,
      remainingBalance: { sol: 9.6, usdt: 1000 },
      solLivePriceUsd: null,
    });
    expect(text).toContain("Received: 0.6000 SOL (USDT UNKNOWN)");
    expect(text).toContain("Position closed.");
  });
});

describe("dual currency — portfolio and positions", () => {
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
          currentValueUsd: 1.2,
          unrealisedPnlUsd: 0.2,
          pnlPct: 20,
        },
      ],
    },
    sol: { priceUsd: RATE, live: true },
    solLivePriceUsd: RATE,
  } as never;

  it("portfolio shows cash, positions and totals in SOL and USDT", () => {
    const text = formatPortfolioText(portfolio);
    expect(text).toContain("Cash:           10.0000 SOL (≈$1,500.00)");
    expect(text).toContain("1,000.00 USDT (≈6.6667 SOL)");
    expect(text).toContain("Cash value:     $2,500.00 (≈16.6667 SOL)");
    expect(text).toContain("Positions:      $120.00 (≈0.8000 SOL)");
    expect(text).toContain("Total value:    $2,620.00 (≈17.4667 SOL)");
    expect(text).toContain("Unrealised PnL: 🟢 +$12.50 (≈+0.0833 SOL)");
    expect(text).toContain("TEST");
    expect(text).toContain("Entry: $0.001000");
    expect(text).toContain("Value: $1.20 (≈0.008000 SOL)");
    expect(text).toContain("PnL:   🟢 +$0.20");
  });

  it("portfolio shows UNKNOWN for SOL-derived USD when the rate is missing", () => {
    const noRate = {
      ...portfolio,
      sol: { priceUsd: 150, live: false },
      solLivePriceUsd: null,
    } as never;
    const text = formatPortfolioText(noRate);
    expect(text).toContain("10.0000 SOL (USDT UNKNOWN)");
    expect(text).toContain("Cash value:     UNKNOWN in USDT");
    expect(text).toContain("Total value:    UNKNOWN");
    expect(text).toContain("Positions:      $120.00 (SOL UNKNOWN)");
    // The USDT cash itself is still exact — it is not derived from SOL.
    expect(text).toContain("1,000.00 USDT");
    // Never present the fallback-derived total as real.
    expect(text).not.toContain("Total value:    $2,620.00");
  });

  it("positions show entry, current price and value in both currencies", () => {
    const text = formatPositionsText(
      [
        {
          symbol: "TEST",
          mint_address: "So11111111111111111111111111111111111111112",
          quantity: 1000,
          avg_entry_price: 0.001,
          funding_currency: "SOL",
        },
      ] as never,
      {
        positions: [],
        prices: new Map([["So11111111111111111111111111111111111111112", 0.0012]]),
        solPriceUsd: RATE,
      } as never,
    );
    expect(text).toContain("Entry: $0.001000");
    expect(text).toContain("Now:   $0.001200");
    expect(text).toContain("Value: $1.20 (≈0.008000 SOL)");
  });

  it("positions show UNKNOWN for the SOL side when the rate is missing", () => {
    const text = formatPositionsText(
      [
        {
          symbol: "TEST",
          mint_address: "So11111111111111111111111111111111111111112",
          quantity: 1000,
          avg_entry_price: 0.001,
          funding_currency: "SOL",
        },
      ] as never,
    );
    expect(text).toContain("SOL UNKNOWN");
  });
});

describe("dual currency — trade history", () => {
  it("shows amounts, fees and PnL in both currencies at the current rate", () => {
    const text = formatHistoryText(
      [
        { side: "buy", quantity: 1000, price: 0.001, amount: 1, funding_currency: "SOL", fee: 0.003, realised_pnl_usd: 0 },
        { side: "sell", quantity: 500, price: 0.0012, amount: 0.6, funding_currency: "SOL", fee: 0.0018, realised_pnl_usd: 0.1 },
      ] as never,
      RATE,
    );
    expect(text).toContain("BUY");
    expect(text).toContain("Amount: 1.0000 SOL (≈$150.00)");
    expect(text).toContain("SELL");
    expect(text).toContain("PnL: 🟢 +$0.10");
    expect(text).toContain("SOL: $150.00 (live)");
  });

  it("shows UNKNOWN when the rate is missing", () => {
    const text = formatHistoryText(
      [{ side: "buy", quantity: 1000, price: 0.001, amount: 1, funding_currency: "SOL", fee: 0.003, realised_pnl_usd: 0 }] as never,
      null,
    );
    expect(text).toContain("1.0000 SOL (USDT UNKNOWN)");
    expect(text).toContain("SOL: UNKNOWN");
  });
});
