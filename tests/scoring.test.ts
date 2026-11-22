import { describe, expect, it } from "vitest";
import { scoreToken, buildTokenPreview } from "../src/analysis/index.js";
import type { PairInfo } from "../src/providers/dexscreener.js";
import type { MintInfo } from "../src/providers/rpc.js";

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
    buys24h: 700,
    sells24h: 300,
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
    largestAccounts: [],
    top10SharePct: 15,
    verified: true,
    ...over,
  };
}

describe("Zeus token scoring", () => {
  it("scores a strong token highly with no warnings", () => {
    const s = scoreToken(pair(), mint());
    expect(s.score).toBeGreaterThan(80);
    expect(s.warnings).toHaveLength(0);
    expect(s.reasons.length).toBeGreaterThan(5);
  });

  it("scores no market data as 0 with a warning", () => {
    const s = scoreToken(null, mint());
    expect(s.score).toBe(0);
    expect(s.warnings.join(" ")).toMatch(/No market data/i);
  });

  it("caps the score at 60 when mint authority is active, and warns", () => {
    const s = scoreToken(pair(), mint({ mintAuthority: "SomeAuthority11111111111111111111111111" }));
    expect(s.score).toBeLessThanOrEqual(60);
    expect(s.warnings.join(" ")).toMatch(/Mint authority/i);
  });

  it("caps the score at 60 when freeze authority is active", () => {
    const s = scoreToken(pair(), mint({ freezeAuthority: "Freeze11111111111111111111111111111111" }));
    expect(s.score).toBeLessThanOrEqual(60);
    expect(s.warnings.join(" ")).toMatch(/Freeze authority/i);
  });

  it("warns on thin liquidity, low volume and concentrated holders", () => {
    const s = scoreToken(
      pair({ liquidityUsd: 1000, volumeUsd24h: 1000 }),
      mint({ top10SharePct: 45 }),
    );
    expect(s.warnings.join(" ")).toMatch(/Liquidity under/);
    expect(s.warnings.join(" ")).toMatch(/Volume 24h under/);
    expect(s.warnings.join(" ")).toMatch(/Top-10 holders/);
  });

  it("treats unknown on-chain data as UNKNOWN, not a pass", () => {
    const s = scoreToken(pair(), mint({ mintAuthority: "UNKNOWN", freezeAuthority: "UNKNOWN", top10SharePct: null, verified: false }));
    expect(s.warnings.join(" ")).toMatch(/UNKNOWN/);
    expect(s.score).toBeLessThan(90);
  });
});

describe("Zeus token preview", () => {
  const mintAddr = "So11111111111111111111111111111111111111112";

  it("builds a preview from market + on-chain data", async () => {
    const preview = await buildTokenPreview(
      mintAddr,
      { getPairByMint: async () => pair(), getSolPriceUsd: async () => 100 },
      { getMintInfo: async () => mint() },
    );
    expect(preview.symbol).toBe("TEST");
    expect(preview.priceUsd).toBe(0.001);
    expect(preview.marketAvailable).toBe(true);
    expect(preview.onChainAvailable).toBe(true);
    expect(preview.score.score).toBeGreaterThan(80);
  });

  it("rejects an invalid mint address", async () => {
    await expect(
      buildTokenPreview("not-a-mint", { getPairByMint: async () => null, getSolPriceUsd: async () => null }, null),
    ).rejects.toThrow(/Invalid Solana mint/);
  });

  it("shows UNKNOWN instead of fake data when the provider fails", async () => {
    const preview = await buildTokenPreview(
      mintAddr,
      {
        getPairByMint: async () => {
          throw new Error("DexScreener down");
        },
        getSolPriceUsd: async () => null,
      },
      null,
    );
    expect(preview.marketAvailable).toBe(false);
    expect(preview.priceUsd).toBeNull();
    expect(preview.score.score).toBe(0);
    expect(preview.score.warnings.join(" ")).toMatch(/No market data/);
  });

  it("shows UNKNOWN when no pair exists for the mint", async () => {
    const preview = await buildTokenPreview(
      mintAddr,
      { getPairByMint: async () => null, getSolPriceUsd: async () => null },
      { getMintInfo: async () => mint({ verified: false, mintAuthority: "UNKNOWN", freezeAuthority: "UNKNOWN", top10SharePct: null }) },
    );
    expect(preview.symbol).toBe("UNKNOWN");
    expect(preview.score.score).toBe(0);
  });
});
