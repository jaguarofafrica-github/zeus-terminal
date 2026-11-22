import { describe, expect, it } from "vitest";
import { openTestDatabase } from "../src/db/index.js";
import { PaperTradingEngine } from "../src/trading/paperEngine.js";
import {
  checkBuyLimits,
  DEFAULT_RISK_SETTINGS,
  evaluateRiskRule,
  RiskLimitError,
} from "../src/trading/risk.js";
import {
  formatPositionRiskText,
  formatRiskSettingsText,
  formatRiskTriggerNotification,
  RiskService,
} from "../src/services/risk.js";
import type { MarketDataProvider, PairInfo } from "../src/providers/dexscreener.js";

const SOL = 150;
const MINT = "So11111111111111111111111111111111111111112";
const USER = "7092747764";

function engineWithUser() {
  const db = openTestDatabase();
  const engine = new PaperTradingEngine(db);
  const userId = engine.ensureUser(USER);
  return { db, engine, userId };
}

function buyAt(engine: PaperTradingEngine, userId: number, amount: number, price = 1, key = `buy-${Math.random()}`) {
  return engine.buy({
    userId,
    mintAddress: MINT,
    chainId: "solana",
    symbol: "TST",
    priceUsd: price,
    solPriceUsd: SOL,
    fundingCurrency: "USDT",
    fundingAmount: amount,
    idempotencyKey: key,
  });
}

/** Fake market: fixed price per mint, fixed SOL price. */
function fakeMarket(priceByMint: Map<string, number>, sol = SOL): MarketDataProvider {
  return {
    async getPairByMint(mint: string): Promise<PairInfo | null> {
      const price = priceByMint.get(mint);
      if (price === undefined) return null;
      return {
        mintAddress: mint,
        chainId: "solana",
        symbol: "TST",
        name: "Test",
        priceUsd: price,
        marketCapUsd: 1_000_000,
        fdvUsd: 1_000_000,
        liquidityUsd: 100_000,
        volumeUsd24h: 500_000,
        buys24h: 100,
        sells24h: 50,
        priceChangeH1: 0,
        priceChangeH6: 0,
        priceChangeH24: 0,
        dexId: "raydium",
        pairAddress: "pair",
        pairCreatedAt: null,
      };
    },
    async getSolPriceUsd(): Promise<number | null> {
      return sol;
    },
  };
}

describe("evaluateRiskRule — pure trigger math", () => {
  it("stop loss fires at or below the trigger price, not above it", () => {
    const rule = { stop_loss_pct: 10, take_profit_pct: null, take_profit_sell_pct: 100, trailing_stop_pct: null, trailing_high_price_usd: null };
    expect(evaluateRiskRule(rule, 1, 0.95).decision).toBeNull();
    expect(evaluateRiskRule(rule, 1, 0.9).decision?.kind).toBe("stop_loss");
    expect(evaluateRiskRule(rule, 1, 0.85).decision?.sellPct).toBe(100);
  });

  it("take profit fires at or above the trigger price, with the partial sell %", () => {
    const rule = { stop_loss_pct: null, take_profit_pct: 50, take_profit_sell_pct: 25, trailing_stop_pct: null, trailing_high_price_usd: null };
    expect(evaluateRiskRule(rule, 1, 1.4).decision).toBeNull();
    const d = evaluateRiskRule(rule, 1, 1.5).decision;
    expect(d?.kind).toBe("take_profit");
    expect(d?.sellPct).toBe(25);
  });

  it("trailing stop ratchets up only and fires X% below the highest price", () => {
    const rule = { stop_loss_pct: null, take_profit_pct: null, take_profit_sell_pct: 100, trailing_stop_pct: 10, trailing_high_price_usd: 1.0 };
    // Price rises to 1.20 — no trigger, high ratchets to 1.20.
    const up = evaluateRiskRule(rule, 1, 1.2);
    expect(up.decision).toBeNull();
    expect(up.newHigh).toBe(1.2);
    // Price falls to 1.15 — still above the 1.08 trigger, high stays 1.20.
    const dip = evaluateRiskRule({ ...rule, trailing_high_price_usd: 1.2 }, 1, 1.15);
    expect(dip.decision).toBeNull();
    expect(dip.newHigh).toBe(1.2);
    // Price falls to 1.05 — below 1.20 × 0.9 = 1.08, fires.
    expect(evaluateRiskRule({ ...rule, trailing_high_price_usd: 1.2 }, 1, 1.05).decision?.kind).toBe("trailing_stop");
  });

  it("stop loss beats take profit when both could fire", () => {
    const rule = { stop_loss_pct: null, take_profit_pct: 20, take_profit_sell_pct: 100, trailing_stop_pct: 10, trailing_high_price_usd: 1.5 };
    // High 1.50, trailing trigger 1.35; TP trigger 1.20. At 1.30 both are
    // past their trigger — trailing (capital protection) wins.
    expect(evaluateRiskRule(rule, 1, 1.3).decision?.kind).toBe("trailing_stop");
  });

  it("no rules set means no decision", () => {
    const rule = { stop_loss_pct: null, take_profit_pct: null, take_profit_sell_pct: 100, trailing_stop_pct: null, trailing_high_price_usd: null };
    expect(evaluateRiskRule(rule, 1, 0.01).decision).toBeNull();
    expect(evaluateRiskRule(rule, 1, 99).decision).toBeNull();
  });
});

describe("checkBuyLimits — pure account-limit checks", () => {
  const base = {
    settings: DEFAULT_RISK_SETTINGS,
    amountUsd: 100,
    riskUsd: 100,
    openPositionCount: 0,
    addsToExistingPosition: false,
    exposureAfterPct: 10,
    realisedPnlTodayUsd: 0,
    feeBps: 30,
    slippageBps: 50,
  };
  it("passes when everything is inside the limits", () => {
    expect(() => checkBuyLimits(base)).not.toThrow();
  });
  it("rejects a buy over the max position size", () => {
    expect(() => checkBuyLimits({ ...base, amountUsd: 501 })).toThrow(RiskLimitError);
  });
  it("rejects a buy whose at-risk amount exceeds the per-trade risk", () => {
    expect(() => checkBuyLimits({ ...base, riskUsd: 501 })).toThrow(RiskLimitError);
  });
  it("rejects a new position when the open-position cap is reached", () => {
    expect(() => checkBuyLimits({ ...base, openPositionCount: 5 })).toThrow(RiskLimitError);
    // Adding to an existing position does not open a new one — allowed.
    expect(() => checkBuyLimits({ ...base, openPositionCount: 5, addsToExistingPosition: true })).not.toThrow();
  });
  it("rejects a buy that would breach max exposure", () => {
    expect(() => checkBuyLimits({ ...base, exposureAfterPct: 80.1 })).toThrow(RiskLimitError);
  });
  it("rejects new buys after the daily loss limit is hit", () => {
    expect(() => checkBuyLimits({ ...base, realisedPnlTodayUsd: -100 })).toThrow(RiskLimitError);
    expect(() => checkBuyLimits({ ...base, realisedPnlTodayUsd: -99.99 })).not.toThrow();
  });
  it("rejects fee / slippage above the caps", () => {
    expect(() => checkBuyLimits({ ...base, feeBps: 101 })).toThrow(RiskLimitError);
    expect(() => checkBuyLimits({ ...base, slippageBps: 101 })).toThrow(RiskLimitError);
  });
});

describe("risk settings — persistence and validation", () => {
  it("defaults are returned for a new user and a patch persists", () => {
    const { engine, userId } = engineWithUser();
    const defaults = engine.getRiskSettings(userId);
    expect(defaults.max_position_size_usd).toBe(500);
    expect(defaults.max_open_positions).toBe(5);
    const updated = engine.setRiskSettings(userId, { max_position_size_usd: 250, max_open_positions: 3 });
    expect(updated.max_position_size_usd).toBe(250);
    expect(updated.max_open_positions).toBe(3);
    expect(updated.daily_loss_limit_usd).toBe(100); // untouched field keeps its value
    expect(engine.getRiskSettings(userId).max_position_size_usd).toBe(250);
  });

  it("rejects invalid settings values", () => {
    const { engine, userId } = engineWithUser();
    expect(() => engine.setRiskSettings(userId, { max_exposure_pct: 5 })).toThrow(RiskLimitError);
    expect(() => engine.setRiskSettings(userId, { max_exposure_pct: 101 })).toThrow(RiskLimitError);
    expect(() => engine.setRiskSettings(userId, { max_open_positions: -1 })).toThrow(RiskLimitError);
    expect(() => engine.setRiskSettings(userId, { max_slippage_bps: 5001 })).toThrow(RiskLimitError);
  });

  it("settings screen shows limits in both SOL and USDT", () => {
    const text = formatRiskSettingsText(DEFAULT_RISK_SETTINGS, SOL);
    expect(text).toContain("Max position size");
    expect(text).toContain("$500.00");
    expect(text).toContain("SOL");
    expect(text).toContain("Daily loss limit");
  });
});

describe("engine buy — limit enforcement", () => {
  it("rejects a buy over the max position size and leaves the balance untouched", () => {
    const { engine, userId } = engineWithUser();
    const before = engine.getBalance(userId);
    expect(() => buyAt(engine, userId, 600)).toThrow(RiskLimitError);
    expect(engine.getBalance(userId)).toEqual(before);
    expect(engine.getOpenPositions(userId)).toHaveLength(0);
  });

  it("rejects a buy over the per-trade risk, but a stop loss shrinks the risk", () => {
    const { engine, userId } = engineWithUser();
    engine.setRiskSettings(userId, { per_trade_risk_usd: 10, max_position_size_usd: 0 });
    // $100 with no stop loss risks the full $100 — rejected.
    expect(() => buyAt(engine, userId, 100)).toThrow(RiskLimitError);
    // $100 with a 10% stop loss risks $10 — allowed.
    const ok = engine.buy({
      userId,
      mintAddress: MINT,
      symbol: "TST",
      priceUsd: 1,
      solPriceUsd: SOL,
      fundingCurrency: "USDT",
      fundingAmount: 100,
      idempotencyKey: "buy-sl-ok",
      risk: { stopLossPct: 10 },
    });
    expect(ok.quantity).toBeGreaterThan(0);
  });

  it("rejects a sixth open position when the cap is 5", () => {
    const { engine, userId } = engineWithUser();
    for (let i = 0; i < 5; i++) {
      engine.buy({
        userId,
        mintAddress: `Mint${i}11111111111111111111111111111111111`,
        symbol: `T${i}`,
        priceUsd: 1,
        solPriceUsd: SOL,
        fundingCurrency: "USDT",
        fundingAmount: 10,
        idempotencyKey: `buy-cap-${i}`,
      });
    }
    expect(() =>
      engine.buy({
        userId,
        mintAddress: "Mint511111111111111111111111111111111111",
        symbol: "T5",
        priceUsd: 1,
        solPriceUsd: SOL,
        fundingCurrency: "USDT",
        fundingAmount: 10,
        idempotencyKey: "buy-cap-5",
      }),
    ).toThrow(/Open position limit/);
  });

  it("rejects a buy that would breach max exposure", () => {
    const { engine, userId } = engineWithUser();
    engine.setRiskSettings(userId, { max_exposure_pct: 20, max_position_size_usd: 0, per_trade_risk_usd: 0 });
    // Cash is $2,500 (10 SOL × $150 + $1,000 USDT); $600 is 24% — rejected.
    expect(() => buyAt(engine, userId, 600)).toThrow(/Exposure limit/);
    // $400 is 16% — allowed.
    expect(() => buyAt(engine, userId, 400, 1, "buy-exp-ok")).not.toThrow();
  });

  it("rejects new buys after the daily loss limit is hit", () => {
    const { engine, userId } = engineWithUser();
    engine.setRiskSettings(userId, { max_position_size_usd: 0, per_trade_risk_usd: 0 });
    const bought = buyAt(engine, userId, 500, 1, "buy-loss-1");
    // Sell at half price: realised loss ≈ -$250 (over the $100 daily limit).
    engine.sell({
      userId,
      positionId: bought.positionId,
      fractionPct: 100,
      priceUsd: 0.5,
      solPriceUsd: SOL,
      idempotencyKey: "sell-loss-1",
    });
    expect(engine.getRealisedPnlTodayUsd(userId)).toBeLessThan(-100);
    expect(() => buyAt(engine, userId, 10, 1, "buy-loss-2")).toThrow(/Daily loss limit/);
  });

  it("rejects a buy with slippage above the cap", () => {
    const { engine, userId } = engineWithUser();
    expect(() =>
      engine.buy({
        userId,
        mintAddress: MINT,
        symbol: "TST",
        priceUsd: 1,
        solPriceUsd: SOL,
        fundingCurrency: "USDT",
        fundingAmount: 10,
        idempotencyKey: "buy-slip",
        slippageBps: 200,
      }),
    ).toThrow(/Slippage limit/);
  });
});

describe("position risk rules — set, trigger, partial take profit", () => {
  it("attaches rules at buy time with trigger prices from the entry", () => {
    const { engine, userId } = engineWithUser();
    const bought = engine.buy({
      userId,
      mintAddress: MINT,
      symbol: "TST",
      priceUsd: 1,
      solPriceUsd: SOL,
      fundingCurrency: "USDT",
      fundingAmount: 100,
      idempotencyKey: "buy-rule-1",
      risk: { stopLossPct: 10, takeProfitPct: 50, takeProfitSellPct: 50 },
    });
    const rule = engine.getPositionRiskRule(bought.positionId);
    expect(rule?.stop_loss_pct).toBe(10);
    // Entry includes 50 bps simulated slippage: $1.00 → $1.005 effective.
    expect(rule?.stop_loss_price).toBeCloseTo(bought.avgEntryPriceUsd * 0.9, 6);
    expect(rule?.take_profit_price).toBeCloseTo(bought.avgEntryPriceUsd * 1.5, 6);
    expect(rule?.take_profit_sell_pct).toBe(50);
    expect(rule?.status).toBe("active");
  });

  it("clearing every rule deletes the rule row", () => {
    const { engine, userId } = engineWithUser();
    const bought = buyAt(engine, userId, 100, 1, "buy-rule-2");
    engine.setPositionRiskRule(userId, bought.positionId, { stopLossPct: 20 });
    expect(engine.getPositionRiskRule(bought.positionId)).not.toBeNull();
    const cleared = engine.setPositionRiskRule(userId, bought.positionId, {
      stopLossPct: null,
      takeProfitPct: null,
      trailingStopPct: null,
    });
    expect(cleared).toBeNull();
    expect(engine.getPositionRiskRule(bought.positionId)).toBeNull();
  });

  it("rejects invalid rule percentages", () => {
    const { engine, userId } = engineWithUser();
    const bought = buyAt(engine, userId, 100, 1, "buy-rule-3");
    expect(() => engine.setPositionRiskRule(userId, bought.positionId, { stopLossPct: 0 })).toThrow(RiskLimitError);
    expect(() => engine.setPositionRiskRule(userId, bought.positionId, { stopLossPct: 95 })).toThrow(RiskLimitError);
    expect(() => engine.setPositionRiskRule(userId, bought.positionId, { takeProfitSellPct: 101 })).toThrow(RiskLimitError);
  });

  it("risk rules screen shows the set rules and trigger prices", () => {
    const { engine, userId } = engineWithUser();
    const bought = buyAt(engine, userId, 100, 1, "buy-rule-4");
    const rule = engine.setPositionRiskRule(userId, bought.positionId, { stopLossPct: 10, takeProfitPct: 50 });
    const text = formatPositionRiskText("TST", 1, rule);
    expect(text).toContain("Stop loss: 10%");
    expect(text).toContain("Take profit: 50%");
    expect(text).toContain("not a guaranteed fill");
  });
});

describe("RiskService.checkOnce — simulated trigger sells", () => {
  function setup(price: number, rule: Parameters<PaperTradingEngine["setPositionRiskRule"]>[2]) {
    const { db, engine, userId } = engineWithUser();
    // Auto Sell is OFF by default (notify-only). These Phase 6 tests cover
    // the selling path, so they opt in explicitly.
    engine.setTradingSettings(userId, { auto_sell: true });
    const bought = buyAt(engine, userId, 100, 1, `buy-check-${Math.random()}`);
    engine.setPositionRiskRule(userId, bought.positionId, rule);
    const prices = new Map([[MINT, price]]);
    const service = new RiskService({ db, market: fakeMarket(prices), engine, checkDelayMs: 0 });
    return { db, engine, userId, bought, service };
  }

  it("stop loss fires a full simulated sell and notifies the owner", async () => {
    const { engine, userId, bought, service } = setup(0.85, { stopLossPct: 10 });
    const notes: { tid: string; text: string }[] = [];
    const summary = await service.checkOnce(async (tid, text) => notes.push({ tid, text }));
    expect(summary.triggered).toBe(1);
    expect(summary.notified).toBe(1);
    expect(notes[0].tid).toBe(USER);
    expect(notes[0].text).toContain("STOP LOSS");
    expect(notes[0].text).toContain("NOT a guaranteed fill");
    const pos = engine.getPositionById(userId, bought.positionId);
    expect(pos?.status).toBe("closed");
    expect(engine.getPositionRiskRule(bought.positionId)?.status).toBe("triggered");
  });

  it("a triggered rule never fires twice", async () => {
    const { service } = setup(0.85, { stopLossPct: 10 });
    await service.checkOnce();
    const second = await service.checkOnce();
    expect(second.triggered).toBe(0);
  });

  it("partial take profit sells only the set % and leaves the rest open at the same entry", async () => {
    const { engine, userId, bought, service } = setup(1.6, { takeProfitPct: 50, takeProfitSellPct: 50 });
    const before = engine.getPositionById(userId, bought.positionId);
    const summary = await service.checkOnce();
    expect(summary.triggered).toBe(1);
    const after = engine.getPositionById(userId, bought.positionId);
    expect(after?.status).toBe("open");
    expect(after?.quantity).toBeCloseTo((before?.quantity ?? 0) / 2, 4);
    expect(after?.avg_entry_price).toBeCloseTo(before?.avg_entry_price ?? 0, 6);
  });

  it("trailing stop ratchets up and fires on the pullback", async () => {
    const { db, engine, userId } = engineWithUser();
    const bought = buyAt(engine, userId, 100, 1, "buy-trail-1");
    // Auto Sell is OFF by default (notify-only) — opt in for this sell test.
    engine.setTradingSettings(userId, { auto_sell: true });
    engine.setPositionRiskRule(userId, bought.positionId, { trailingStopPct: 10 });
    const prices = new Map([[MINT, 1.2]]);
    const service = new RiskService({ db, market: fakeMarket(prices), engine, checkDelayMs: 0 });
    // Price up to $1.20 — no trigger, high ratchets to $1.20.
    expect((await service.checkOnce()).triggered).toBe(0);
    expect(engine.getPositionRiskRule(bought.positionId)?.trailing_high_price_usd).toBeCloseTo(1.2, 6);
    // Price pulls back to $1.05 — below $1.20 × 0.9 = $1.08, fires.
    prices.set(MINT, 1.05);
    expect((await service.checkOnce()).triggered).toBe(1);
    expect(engine.getPositionById(userId, bought.positionId)?.status).toBe("closed");
  });

  it("no live price means no trigger and no guess", async () => {
    const { db, engine, userId } = engineWithUser();
    const bought = buyAt(engine, userId, 100, 1, "buy-noprice-1");
    engine.setPositionRiskRule(userId, bought.positionId, { stopLossPct: 10 });
    // Market returns null for every mint — price unknown.
    const service = new RiskService({ db, market: fakeMarket(new Map()), engine, checkDelayMs: 0 });
    const summary = await service.checkOnce();
    expect(summary.triggered).toBe(0);
    expect(engine.getPositionById(userId, bought.positionId)?.status).toBe("open");
    expect(engine.getPositionRiskRule(bought.positionId)?.status).toBe("active");
  });

  it("trigger notification shows proceeds and PnL in SOL and USDT", () => {
    const text = formatRiskTriggerNotification({
      symbol: "TST",
      kind: "stop_loss",
      triggerPriceUsd: 0.9,
      exitPriceUsd: 0.85,
      quantitySold: 100,
      realisedPnlUsd: -15,
      remainingQuantity: 0,
      closed: true,
      solLivePriceUsd: SOL,
    });
    expect(text).toContain("STOP LOSS");
    expect(text).toContain("Trigger: $0.9000");
    expect(text).toContain("Position closed.");
    expect(text).toContain("SOL");
  });
});

describe("RiskService.checkOnce — Auto Trading owns its exits", () => {
  // Turning Auto Trading ON is the permission to buy AND sell
  // autonomously. The Auto Sell switch only governs manual positions —
  // and agent positions once Auto Trading is OFF.
  function setupAgent(price: number, agentOn: boolean, autoSell: boolean) {
    const { db, engine, userId } = engineWithUser();
    if (!autoSell) engine.setTradingSettings(userId, { auto_sell: false });
    else engine.setTradingSettings(userId, { auto_sell: true });
    db.prepare(`INSERT INTO agent_settings (telegram_id, enabled) VALUES (?, ?)`)
      .run(USER, agentOn ? 1 : 0);
    const bought = engine.buy({
      userId,
      mintAddress: MINT,
      chainId: "solana",
      symbol: "TST",
      priceUsd: 1,
      solPriceUsd: SOL,
      fundingCurrency: "USDT",
      fundingAmount: 100,
      idempotencyKey: `buy-agent-${Math.random()}`,
      source: "agent",
    });
    engine.setPositionRiskRule(userId, bought.positionId, { stopLossPct: 10 });
    const service = new RiskService({ db, market: fakeMarket(new Map([[MINT, price]])), engine, checkDelayMs: 0 });
    return { db, engine, userId, bought, service };
  }

  it("agent position sells when Auto Trading is ON even with Auto Sell OFF", async () => {
    const { engine, userId, bought, service } = setupAgent(0.85, true, false);
    const notes: string[] = [];
    const summary = await service.checkOnce(async (_tid, text) => notes.push(text));
    expect(summary.triggered).toBe(1);
    expect(summary.notifyOnly).toBe(0);
    expect(notes[0]).toContain("STOP LOSS");
    expect(notes[0]).not.toContain("NOT EXECUTED");
    expect(engine.getPositionById(userId, bought.positionId)?.status).toBe("closed");
  });

  it("agent position only notifies when Auto Trading is OFF and Auto Sell is OFF", async () => {
    const { engine, userId, bought, service } = setupAgent(0.85, false, false);
    const notes: string[] = [];
    const summary = await service.checkOnce(async (_tid, text) => notes.push(text));
    expect(summary.triggered).toBe(1);
    expect(summary.notifyOnly).toBe(1);
    expect(notes[0]).toContain("NOT EXECUTED");
    expect(notes[0]).toContain("Auto Trading is OFF");
    expect(engine.getPositionById(userId, bought.positionId)?.status).toBe("open");
  });

  it("agent position sells when Auto Trading is OFF but Auto Sell is ON (manual mode)", async () => {
    const { engine, userId, bought, service } = setupAgent(0.85, false, true);
    const summary = await service.checkOnce();
    expect(summary.triggered).toBe(1);
    expect(summary.notifyOnly).toBe(0);
    expect(engine.getPositionById(userId, bought.positionId)?.status).toBe("closed");
  });

  it("manual position only notifies when Auto Sell is OFF (Auto Trading ON changes nothing for it)", async () => {
    const { db, engine, userId } = engineWithUser();
    db.prepare(`INSERT INTO agent_settings (telegram_id, enabled) VALUES (?, 1)`).run(USER);
    const bought = buyAt(engine, userId, 100, 1, `buy-manual-${Math.random()}`);
    engine.setPositionRiskRule(userId, bought.positionId, { stopLossPct: 10 });
    const service = new RiskService({ db, market: fakeMarket(new Map([[MINT, 0.85]])), engine, checkDelayMs: 0 });
    const notes: string[] = [];
    const summary = await service.checkOnce(async (_tid, text) => notes.push(text));
    expect(summary.triggered).toBe(1);
    expect(summary.notifyOnly).toBe(1);
    expect(notes[0]).toContain("Auto Sell is OFF");
    expect(engine.getPositionById(userId, bought.positionId)?.status).toBe("open");
  });
});
