import { describe, expect, it } from "vitest";
import {
  buildTokenPreview,
  formatPreviewText,
  scoreToken,
} from "../src/analysis/index.js";
import { DexScreenerProvider, type PairInfo } from "../src/providers/dexscreener.js";
import {
  computeHolderStats,
  SPL_TOKEN_PROGRAM,
  TOKEN_2022_PROGRAM,
  type MintInfo,
} from "../src/providers/rpc.js";

function pair(over: Partial<PairInfo> = {}): PairInfo {
  return {
    mintAddress: "So11111111111111111111111111111111111111112",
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
    buysH1: 90,
    sellsH1: 40,
    buysH6: 400,
    sellsH6: 200,
    priceChangeH1: 5,
    priceChangeH6: 20,
    priceChangeH24: 60,
    dexId: "raydium",
    pairAddress: "pair123",
    pairCreatedAt: Date.now() - 2 * 24 * 86400000,
    ...over,
  };
}

function mint(over: Partial<MintInfo> = {}): MintInfo {
  return {
    mintAddress: "So11111111111111111111111111111111111111112",
    mintAuthority: null,
    freezeAuthority: null,
    supply: 1_000_000_000,
    decimals: 6,
    largestAccounts: [
      { address: "Holder1111111111111111111111111111111111", amountUi: 80_000_000 },
      { address: "Holder2222222222222222222222222222222222", amountUi: 70_000_000 },
    ],
    top10SharePct: 15,
    largestHolderSharePct: 8,
    tokenProgram: SPL_TOKEN_PROGRAM,
    holderCount: null,
    verified: true,
    ...over,
  };
}

describe("Phase 4 — 10-layer scoring", () => {
  it("has exactly 10 factors whose max points sum to 100", () => {
    const s = scoreToken(pair(), mint());
    expect(s.factors).toHaveLength(10);
    expect(s.factors.map((f) => f.layer)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(s.factors.reduce((sum, f) => sum + f.maxPoints, 0)).toBe(100);
    expect(s.factors.reduce((sum, f) => sum + f.points, 0)).toBe(s.score);
    expect(s.reasons).toHaveLength(10);
  });

  it("scores a strong token highly with verdict STRONG and no warnings", () => {
    const s = scoreToken(pair(), mint());
    expect(s.score).toBeGreaterThan(80);
    expect(s.verdict).toBe("STRONG");
    expect(s.warnings).toHaveLength(0);
    expect(s.factors.find((f) => f.layer === 9)?.points).toBe(10);
  });

  it("scores the SGTAVI-style volatile new token as WATCH (77)", () => {
    const s = scoreToken(
      pair({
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
        pairCreatedAt: Date.now() - 2 * 3_600_000,
      }),
      mint({ top10SharePct: 21.8, largestHolderSharePct: 8.4 }),
    );
    expect(s.score).toBe(77);
    expect(s.verdict).toBe("WATCH");
    expect(s.warnings.join(" ")).toMatch(/thin depth vs churn/);
    expect(s.factors.find((f) => f.layer === 8)?.points).toBe(3);
  });

  it("caps at 60 and forces HIGH RISK when mint or freeze authority is active", () => {
    const withMint = scoreToken(pair(), mint({ mintAuthority: "MintAuth1111111111111111111111111111111" }));
    expect(withMint.score).toBeLessThanOrEqual(60);
    expect(withMint.verdict).toBe("HIGH RISK");
    expect(withMint.warnings.join(" ")).toMatch(/Mint authority is ACTIVE/);
    const withFreeze = scoreToken(pair(), mint({ freezeAuthority: "Freeze11111111111111111111111111111111" }));
    expect(withFreeze.score).toBeLessThanOrEqual(60);
    expect(withFreeze.verdict).toBe("HIGH RISK");
  });

  it("liquidity stability rewards depth that absorbs churn, punishes thin depth", () => {
    const stable = scoreToken(pair({ liquidityUsd: 200_000, volumeUsd24h: 500_000 }), mint());
    expect(stable.factors.find((f) => f.layer === 8)?.points).toBe(10);
    const churny = scoreToken(pair({ liquidityUsd: 10_000, volumeUsd24h: 1_000_000 }), mint());
    expect(churny.factors.find((f) => f.layer === 8)?.points).toBe(3);
    expect(churny.warnings.join(" ")).toMatch(/thin depth vs churn/);
  });

  it("activity factor scores low-transaction tokens low", () => {
    const quiet = scoreToken(pair({ buys24h: 3, sells24h: 2 }), mint());
    expect(quiet.factors.find((f) => f.layer === 4)?.points).toBe(2);
    const busy = scoreToken(pair({ buys24h: 900, sells24h: 600 }), mint());
    expect(busy.factors.find((f) => f.layer === 4)?.points).toBe(10);
  });

  it("market structure penalises FDV far above MCAP and warns", () => {
    const s = scoreToken(pair({ marketCapUsd: 500_000, fdvUsd: 1_800_000 }), mint());
    expect(s.factors.find((f) => f.layer === 10)?.points).toBe(3);
    expect(s.warnings.join(" ")).toMatch(/FDV is 3\.6× MCAP/);
    const micro = scoreToken(pair({ marketCapUsd: 10_000, fdvUsd: 10_000 }), mint());
    expect(micro.factors.find((f) => f.layer === 10)?.points).toBe(2);
  });

  it("warns when the largest holder owns more than 10% of supply", () => {
    const s = scoreToken(pair(), mint({ largestHolderSharePct: 24 }));
    expect(s.warnings.join(" ")).toMatch(/Largest holder owns 24\.0%/);
    // A >20% largest holder also caps the holder-distribution layer at 2.
    expect(s.factors.find((f) => f.layer === 7)?.points).toBe(2);
  });

  it("warns on an unrecognised token program, accepts SPL Token and Token-2022", () => {
    const weird = scoreToken(pair(), mint({ tokenProgram: "WeirdProgram11111111111111111111111111" }));
    expect(weird.warnings.join(" ")).toMatch(/Unrecognised token program/);
    const token2022 = scoreToken(pair(), mint({ tokenProgram: TOKEN_2022_PROGRAM }));
    expect(token2022.warnings.join(" ")).not.toMatch(/Unrecognised token program/);
  });

  it("treats unknown on-chain data as UNKNOWN, not a pass", () => {
    const s = scoreToken(
      pair(),
      mint({ mintAuthority: "UNKNOWN", freezeAuthority: "UNKNOWN", tokenProgram: "UNKNOWN", top10SharePct: null, largestHolderSharePct: null, verified: false }),
    );
    expect(s.warnings.join(" ")).toMatch(/UNKNOWN/);
    expect(s.factors.find((f) => f.layer === 9)?.points).toBe(3);
    expect(s.score).toBeLessThan(90);
  });
});

describe("Phase 4 — holder concentration math", () => {
  it("computes top-10 and largest-holder shares from token accounts", () => {
    const stats = computeHolderStats(
      [
        { address: "A", amountUi: 300 },
        { address: "B", amountUi: 200 },
        { address: "C", amountUi: 100 },
      ],
      1000,
    );
    expect(stats.top10SharePct).toBe(60);
    expect(stats.largestHolderSharePct).toBe(30);
    expect(stats.topAccounts[0]).toEqual({ address: "A", amountUi: 300, sharePct: 30 });
  });

  it("returns null shares when supply is unknown or zero", () => {
    expect(computeHolderStats([{ address: "A", amountUi: 10 }], null).top10SharePct).toBeNull();
    expect(computeHolderStats([{ address: "A", amountUi: 10 }], 0).largestHolderSharePct).toBeNull();
    expect(computeHolderStats([], 1000).top10SharePct).toBeNull();
  });

  it("sorts accounts — the largest is found even when listed last", () => {
    const stats = computeHolderStats(
      [
        { address: "small", amountUi: 1 },
        { address: "big", amountUi: 500 },
      ],
      1000,
    );
    expect(stats.largestHolderSharePct).toBe(50);
    expect(stats.topAccounts[0].address).toBe("big");
  });
});

describe("Phase 4 — DexScreener h1/h6 windows", () => {
  it("maps h1/h6 volume and transactions from the DexScreener response", async () => {
    const fakeFetch = (async () => ({
      ok: true,
      json: async () => [
        {
          chainId: "solana",
          dexId: "raydium",
          pairAddress: "pair123",
          baseToken: { address: "So11111111111111111111111111111111111111112", name: "Test", symbol: "TEST" },
          priceUsd: "0.001",
          marketCap: 500000,
          fdv: 500000,
          liquidity: { usd: 120000 },
          volume: { h24: 1000000, h1: 80000, h6: 400000 },
          txns: {
            h24: { buys: 700, sells: 300 },
            h1: { buys: 90, sells: 40 },
            h6: { buys: 400, sells: 200 },
          },
          priceChange: { h1: 5, h6: 20, h24: 60 },
          pairCreatedAt: Date.now() - 2 * 86400000,
        },
      ],
    })) as unknown as typeof fetch;
    const provider = new DexScreenerProvider(fakeFetch);
    const p = await provider.getPairByMint("So11111111111111111111111111111111111111112");
    expect(p?.volumeUsdH1).toBe(80000);
    expect(p?.volumeUsdH6).toBe(400000);
    expect(p?.buysH1).toBe(90);
    expect(p?.sellsH1).toBe(40);
    expect(p?.buysH6).toBe(400);
    expect(p?.sellsH6).toBe(200);
  });
});

describe("Phase 4 — preview with new analysis", () => {
  const mintAddr = "So11111111111111111111111111111111111111112";

  it("builds a preview with program, largest holder, h1/h6 and verdict", async () => {
    const preview = await buildTokenPreview(
      mintAddr,
      { getPairByMint: async () => pair(), getSolPriceUsd: async () => 100 },
      { getMintInfo: async () => mint() },
    );
    expect(preview.tokenProgram).toBe(SPL_TOKEN_PROGRAM);
    expect(preview.largestHolderSharePct).toBe(8);
    expect(preview.holderCount).toBeNull();
    // Regression: a verified "no authority" (null) must stay null —
    // ?? turned it into "UNKNOWN" and the preview showed UNKNOWN
    // for perfectly safe tokens.
    expect(preview.mintAuthority).toBeNull();
    expect(preview.freezeAuthority).toBeNull();
    expect(formatPreviewText(preview)).toContain("Mint authority:   None ✅");
    expect(formatPreviewText(preview)).toContain("Freeze authority: None ✅");
    expect(preview.volumeUsdH1).toBe(80_000);
    expect(preview.txns24h).toBe(1000);
    expect(preview.liquidityVsVolumeRatio).toBeCloseTo(1000000 / 120000, 5);
    expect(preview.fdvToMcapRatio).toBe(1);
    expect(preview.verdict).toBe("STRONG");
    expect(preview.largestAccounts[0].sharePct).toBe(8);
  });

  it("shows UNKNOWN for program and authorities when the RPC fails", async () => {
    const preview = await buildTokenPreview(
      mintAddr,
      { getPairByMint: async () => pair(), getSolPriceUsd: async () => 100 },
      {
        getMintInfo: async () => {
          throw new Error("RPC down");
        },
      },
    );
    expect(preview.onChainAvailable).toBe(false);
    expect(preview.tokenProgram).toBe("UNKNOWN");
    expect(preview.mintAuthority).toBe("UNKNOWN");
    expect(preview.freezeAuthority).toBe("UNKNOWN");
    expect(preview.score.warnings.join(" ")).toMatch(/UNKNOWN/);
  });

  it("renders the new preview sections in the clean card style", async () => {
    const preview = await buildTokenPreview(
      mintAddr,
      { getPairByMint: async () => pair(), getSolPriceUsd: async () => 100 },
      { getMintInfo: async () => mint() },
    );
    const text = formatPreviewText(preview);
    expect(text).toContain("📊 MOMENTUM & ACTIVITY");
    expect(text).toContain("Why this score:");
    expect(text).toContain("1. Liquidity depth");
    expect(text).toContain("10. Market structure");
    expect(text).toContain("Token program: SPL Token ✅");
    expect(text).toContain("Largest holder:");
    expect(text).toContain("Holder count: UNKNOWN");
    expect(text).toContain("not necessarily unique holders");
    expect(text).toContain("STRONG");
    expect(text).toContain("analytical only, NOT a promise of profit");
  });

  it("renders warnings in a separate block when the token is risky", async () => {
    const preview = await buildTokenPreview(
      mintAddr,
      {
        getPairByMint: async () =>
          pair({ marketCapUsd: 500_000, fdvUsd: 1_800_000, liquidityUsd: 5000, volumeUsd24h: 1000 }),
        getSolPriceUsd: async () => 100,
      },
      { getMintInfo: async () => mint({ top10SharePct: 45, largestHolderSharePct: 22 }) },
    );
    const text = formatPreviewText(preview);
    expect(text).toContain("⚠️ WARNINGS");
    expect(text).toContain("Liquidity under $8,000");
    expect(text).toContain("Largest holder owns 22.0%");
    expect(text).toContain("FDV is 3.6× MCAP");
  });
});
