/**
 * Auto Trading Agent tests — Paper autopilot (Clawd-style "Activate agent").
 *
 * Strategy tests are pure: only STRONG setups with no critical warnings
 * are picked. Service tests run the real cycle against a fake market +
 * fake RPC (no network): the real buildTokenPreview scores the fixtures,
 * the real PaperTradingEngine executes the simulated buy, and the agent
 * logs every decision. Nothing here touches live trading — the agent
 * never trades live by design.
 */
import { describe, expect, it } from "vitest";
import { openTestDatabase } from "../src/db/index.js";
import { PaperTradingEngine } from "../src/trading/paperEngine.js";
import { ScannerService } from "../src/scanner/index.js";
import { AgentService, AGENT_CYCLE_MS, AGENT_COOLDOWN_MS } from "../src/services/autoTrading.js";
import { pickSetup, criticalBlockReason } from "../src/trading/agentStrategy.js";
import type { TokenPreview } from "../src/analysis/index.js";
import type { MarketDataProvider, PairInfo } from "../src/providers/dexscreener.js";
import { SPL_TOKEN_PROGRAM, type MintInfo, type RpcProvider } from "../src/providers/rpc.js";

const OWNER = "7092747764";
const OTHER = "123456789";
const MINT = "So11111111111111111111111111111111111111112";
const MINT2 = "Aa11111111111111111111111111111111111111111";

/** Strong market fixture (same shape as tests/analysis.test.ts). */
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

function mintInfo(over: Partial<MintInfo> = {}): MintInfo {
  return {
    mintAddress: MINT,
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

/** Minimal preview for pure strategy tests (cast — only the fields the
 * strategy reads are filled). */
function preview(over: Partial<TokenPreview> = {}): TokenPreview {
  return {
    mintAddress: MINT,
    chainId: "solana",
    symbol: "TEST",
    priceUsd: 0.001,
    liquidityUsd: 120_000,
    mintAuthority: null,
    freezeAuthority: null,
    top10SharePct: 15,
    verdict: "STRONG",
    score: { score: 86, verdict: "STRONG", reasons: [], warnings: [], factors: [] },
    ...over,
  } as unknown as TokenPreview;
}

function fakeMarket(opts: { throwScan?: boolean; mintAuth?: string | null } = {}): MarketDataProvider {
  const market = {
    async getPairByMint(m: string): Promise<PairInfo | null> {
      return m === MINT ? pair() : null;
    },
    async getPairByMintOnChain(_c: string, m: string): Promise<PairInfo | null> {
      return m === MINT ? pair() : null;
    },
    async getLatestTokenProfiles(): Promise<{ tokenAddress: string }[]> {
      if (opts.throwScan) throw new Error("DexScreener down");
      return [{ tokenAddress: MINT }];
    },
    async getTopBoostedTokens(): Promise<{ tokenAddress: string }[]> {
      if (opts.throwScan) throw new Error("DexScreener down");
      return [];
    },
    async getSolPriceUsd(): Promise<number | null> {
      return 150;
    },
  };
  return market as unknown as MarketDataProvider;
}

function fakeRpc(opts: { mintAuth?: string | null } = {}): RpcProvider {
  return {
    async getMintInfo(m: string): Promise<MintInfo | null> {
      if (m !== MINT) return null;
      return mintInfo({ mintAuthority: opts.mintAuth ?? null });
    },
  } as unknown as RpcProvider;
}

function freshAgent(opts: { throwScan?: boolean; mintAuth?: string | null } = {}) {
  const db = openTestDatabase();
  const engine = new PaperTradingEngine(db, { feeBps: 0, slippageBps: 0 });
  const scanner = new ScannerService(db, fakeMarket(opts), fakeRpc(opts));
  const agent = new AgentService({
    db,
    scanner,
    market: fakeMarket(opts),
    rpc: fakeRpc(opts),
    engine,
    ownerTelegramId: OWNER,
    solPriceFallbackUsd: 150,
  });
  return { db, engine, scanner, agent };
}

describe("agent strategy — setup selection", () => {
  it("picks a STRONG setup with no warnings", () => {
    const { pick, decisions } = pickSetup({
      previews: [preview()],
      minScore: 80,
      heldMints: new Set(),
      recentlyTradedMints: new Set(),
    });
    expect(pick?.mintAddress).toBe(MINT);
    expect(decisions).toHaveLength(1);
    expect(decisions[0]?.ok).toBe(true);
  });

  it("blocks mint authority, freeze authority, concentration and HIGH RISK", () => {
    expect(criticalBlockReason(preview({ mintAuthority: "MintAuth1111111111111111111111111111111" }))).toMatch(/mint authority/);
    expect(criticalBlockReason(preview({ freezeAuthority: "Freeze11111111111111111111111111111111" }))).toMatch(/freeze authority/);
    expect(criticalBlockReason(preview({ top10SharePct: 60 }))).toMatch(/too concentrated/);
    expect(criticalBlockReason(preview({ verdict: "HIGH RISK", score: { score: 30, verdict: "HIGH RISK", reasons: [], warnings: [], factors: [] } }))).toMatch(/HIGH RISK/);
    expect(criticalBlockReason(preview({ chainId: "bsc" }))).toMatch(/not Solana/);
  });

  it("blocks unverifiable authorities — UNKNOWN is never assumed safe", () => {
    expect(criticalBlockReason(preview({ mintAuthority: "UNKNOWN" }))).toMatch(/could not be verified/);
    expect(criticalBlockReason(preview({ freezeAuthority: "UNKNOWN" }))).toMatch(/could not be verified/);
  });

  it("blocks scores below the minimum, non-STRONG verdicts, held and recently traded mints", () => {
    const base = { previews: [preview()], minScore: 80, heldMints: new Set<string>(), recentlyTradedMints: new Set<string>() };
    expect(pickSetup({ ...base, previews: [preview({ score: { score: 70, verdict: "WATCH", reasons: [], warnings: [], factors: [] }, verdict: "WATCH" })] }).pick).toBeNull();
    expect(pickSetup({ ...base, heldMints: new Set([MINT]) }).pick).toBeNull();
    expect(pickSetup({ ...base, recentlyTradedMints: new Set([MINT]) }).pick).toBeNull();
    expect(pickSetup({ ...base, previews: [preview({ priceUsd: null })] }).pick).toBeNull();
  });

  it("picks the highest score, breaking ties on deeper liquidity", () => {
    const a = preview({ mintAddress: MINT, score: { score: 85, verdict: "STRONG", reasons: [], warnings: [], factors: [] } });
    const b = preview({ mintAddress: MINT2, symbol: "B", score: { score: 88, verdict: "STRONG", reasons: [], warnings: [], factors: [] } });
    expect(pickSetup({ previews: [a, b], minScore: 80, heldMints: new Set(), recentlyTradedMints: new Set() }).pick?.mintAddress).toBe(MINT2);
    const c = preview({ mintAddress: MINT2, symbol: "B", score: { score: 85, verdict: "STRONG", reasons: [], warnings: [], factors: [] }, liquidityUsd: 500_000 });
    expect(pickSetup({ previews: [a, c], minScore: 80, heldMints: new Set(), recentlyTradedMints: new Set() }).pick?.mintAddress).toBe(MINT2);
  });
});

describe("agent service — settings and gating", () => {
  it("defaults to OFF with safe presets, and is owner-only", () => {
    const { agent } = freshAgent();
    const s = agent.getSettings(OWNER);
    expect(s.enabled).toBe(false);
    expect(s.buyAmountSol).toBe(0.05);
    expect(s.maxTradesPerDay).toBe(10);
    expect(s.minScore).toBe(80);
    expect(() => agent.getSettings(OTHER)).toThrow(/owner-only/);
    expect(() => agent.setEnabled(OTHER, true)).toThrow(/owner-only/);
  });

  it("validates setting changes, and 0 means unlimited trades/day", () => {
    const { agent } = freshAgent();
    expect(() => agent.updateSettings(OWNER, { buyAmountSol: 0 })).toThrow();
    expect(() => agent.updateSettings(OWNER, { buyAmountSol: 5 })).toThrow();
    expect(() => agent.updateSettings(OWNER, { minScore: 50 })).toThrow();
    expect(() => agent.updateSettings(OWNER, { maxTradesPerDay: -1 })).toThrow();
    expect(() => agent.updateSettings(OWNER, { maxTradesPerDay: 51 })).toThrow();
    expect(() => agent.updateSettings(OWNER, { stopLossPct: 100 })).toThrow();
    expect(() => agent.updateSettings(OWNER, { trailingStopPct: 51 })).toThrow();
    expect(() => agent.updateSettings(OWNER, { trailingStopPct: -1 })).toThrow();
    expect(agent.updateSettings(OWNER, { trailingStopPct: 0 }).trailingStopPct).toBe(0);
    expect(agent.updateSettings(OWNER, { trailingStopPct: 5 }).trailingStopPct).toBe(5);
    const s = agent.updateSettings(OWNER, { buyAmountSol: 0.1, minScore: 85 });
    expect(s.buyAmountSol).toBe(0.1);
    expect(s.minScore).toBe(85);
    expect(agent.updateSettings(OWNER, { maxTradesPerDay: 0 }).maxTradesPerDay).toBe(0);
  });

  it("does nothing while disabled", async () => {
    const { agent } = freshAgent();
    const r = await agent.runCycleOnce(OWNER);
    expect(r.ran).toBe(false);
    expect(r.action).toBe("disabled");
  });
});

describe("agent service — full cycle (real engine, fake market)", () => {
  it("buys the strongest setup in Paper and logs it as an agent trade", async () => {
    const { db, engine, agent } = freshAgent();
    agent.setEnabled(OWNER, true);
    const r = await agent.runCycleOnce(OWNER);
    expect(r.action).toBe("buy");
    const userId = engine.ensureUser(OWNER);
    const positions = engine.getOpenPositions(userId);
    expect(positions).toHaveLength(1);
    expect(positions[0]?.mint_address).toBe(MINT);
    const trades = engine.getTradeHistory(userId, 5);
    expect(trades[0]?.side).toBe("buy");
    const source = (db.prepare("SELECT source FROM trades WHERE id = ?").get(trades[0]?.id) as { source: string }).source;
    expect(source).toBe("agent");
    // Risk rules attached by the buy — the scalping profile.
    const rule = db.prepare("SELECT * FROM position_risk_rules WHERE position_id = ?").get(positions[0]?.id) as Record<string, unknown> | undefined;
    expect(rule).toBeDefined();
    expect(rule?.stop_loss_pct).toBe(8);
    expect(rule?.take_profit_pct).toBe(15);
    expect(rule?.trailing_stop_pct).toBe(5);
    // Status tallies the agent trade.
    const status = agent.getStatus(OWNER);
    expect(status.stats.tradesToday).toBe(1);
    expect(status.stats.agentBuys).toBe(1);
    expect(status.stats.openAgentPositions).toBe(1);
    expect(status.recent.some((a) => a.action === "buy" && a.mint === MINT)).toBe(true);
  });

  it("does not buy a token with mint authority active", async () => {
    const { engine, agent } = freshAgent({ mintAuth: "MintAuth1111111111111111111111111111111" });
    agent.setEnabled(OWNER, true);
    const r = await agent.runCycleOnce(OWNER);
    expect(r.action).toBe("no-setup");
    const userId = engine.ensureUser(OWNER);
    expect(engine.getOpenPositions(userId)).toHaveLength(0);
    expect(agent.recentActivity(OWNER, 5).some((a) => a.action === "skip" && /mint authority/.test(a.reason))).toBe(true);
  });

  it("does not re-buy the same mint on the next cycle (held + cooldown)", async () => {
    const { agent } = freshAgent();
    agent.setEnabled(OWNER, true);
    expect((await agent.runCycleOnce(OWNER)).action).toBe("buy");
    const second = await agent.runCycleOnce(OWNER);
    expect(["cooldown", "no-setup"]).toContain(second.action);
    expect(agent.getStatus(OWNER).stats.tradesToday).toBe(1);
  });

  it("stops at the daily cap", async () => {
    const { agent } = freshAgent();
    agent.setEnabled(OWNER, true);
    agent.updateSettings(OWNER, { maxTradesPerDay: 1 });
    expect((await agent.runCycleOnce(OWNER)).action).toBe("buy");
    const second = await agent.runCycleOnce(OWNER);
    expect(second.action).toBe("cap");
  });

  it("defaults to the scalping profile (2-min cycle, tight exits)", () => {
    const { agent } = freshAgent();
    const s = agent.getSettings(OWNER);
    expect(s.stopLossPct).toBe(8);
    expect(s.takeProfitPct).toBe(15);
    expect(s.trailingStopPct).toBe(5);
    expect(s.minScore).toBe(80);
    expect(AGENT_CYCLE_MS).toBe(120_000);
    expect(AGENT_COOLDOWN_MS).toBe(60_000);
  });

  it("unlimited (0) never hits the daily cap", async () => {
    const { db, agent } = freshAgent();
    agent.setEnabled(OWNER, true);
    agent.updateSettings(OWNER, { maxTradesPerDay: 0 });
    expect((await agent.runCycleOnce(OWNER)).action).toBe("buy");
    // Force a huge daily count — with unlimited the cap must not fire.
    db.prepare("UPDATE agent_settings SET trades_today = 99 WHERE telegram_id = ?").run(OWNER);
    const second = await agent.runCycleOnce(OWNER);
    expect(second.action).not.toBe("cap");
    expect(second.action).toBe("cooldown");
  });

  it("auto-pauses after three consecutive scan failures", async () => {
    const { agent } = freshAgent({ throwScan: true });
    agent.setEnabled(OWNER, true);
    expect((await agent.runCycleOnce(OWNER)).action).toBe("error");
    expect((await agent.runCycleOnce(OWNER)).action).toBe("error");
    expect((await agent.runCycleOnce(OWNER)).action).toBe("error");
    expect(agent.getSettings(OWNER).paused).toBe(true);
    const fourth = await agent.runCycleOnce(OWNER);
    expect(fourth.ran).toBe(false);
    expect(fourth.action).toBe("paused");
    expect(agent.recentActivity(OWNER, 3).some((a) => a.action === "pause")).toBe(true);
  });
});
