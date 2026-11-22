import { describe, expect, it, beforeEach } from "vitest";
import { openDatabase } from "../src/db/index.js";
import {
  PaperTradingEngine,
  InsufficientBalanceError,
  InvalidTradeError,
} from "../src/trading/paperEngine.js";
import type { ZeusDatabase } from "../src/db/index.js";

function freshEngine(opts: { feeBps?: number; slippageBps?: number } = {}) {
  const db: ZeusDatabase = openDatabase(":memory:");
  const engine = new PaperTradingEngine(db, { feeBps: 0, slippageBps: 0, ...opts });
  const userId = engine.ensureUser("123", "tester", "Test");
  return { db, engine, userId };
}

const MINT = "So11111111111111111111111111111111111111112";

describe("Zeus Paper Trading engine", () => {
  let ctx: ReturnType<typeof freshEngine>;
  beforeEach(() => {
    ctx = freshEngine();
  });

  it("starts with 10 SOL + 1,000 USDT", () => {
    expect(ctx.engine.getBalance(ctx.userId)).toEqual({ sol: 10, usdt: 1000 });
  });

  it("buys with USDT at the quoted price, no fees when fee=0", () => {
    const r = ctx.engine.buy({
      userId: ctx.userId,
      mintAddress: MINT,
      symbol: "TEST",
      priceUsd: 0.1,
      solPriceUsd: 100,
      fundingCurrency: "USDT",
      fundingAmount: 100,
      idempotencyKey: "buy-1",
    });
    expect(r.quantity).toBeCloseTo(1000, 6);
    expect(r.effectivePriceUsd).toBeCloseTo(0.1, 6);
    expect(r.remainingBalance.usdt).toBeCloseTo(900, 6);
    expect(r.positionQuantity).toBeCloseTo(1000, 6);
    expect(r.avgEntryPriceUsd).toBeCloseTo(0.1, 6);
  });

  it("buys with SOL converting via the SOL price", () => {
    const r = ctx.engine.buy({
      userId: ctx.userId,
      mintAddress: MINT,
      symbol: "TEST",
      priceUsd: 0.5,
      solPriceUsd: 100,
      fundingCurrency: "SOL",
      fundingAmount: 1,
      idempotencyKey: "buy-sol-1",
    });
    // 1 SOL = $100, $100 / $0.50 = 200 tokens
    expect(r.quantity).toBeCloseTo(200, 6);
    expect(r.remainingBalance.sol).toBeCloseTo(9, 6);
  });

  it("averages entry price on a second buy of the same mint", () => {
    ctx.engine.buy({ userId: ctx.userId, mintAddress: MINT, symbol: "T", priceUsd: 0.1, solPriceUsd: 100, fundingCurrency: "USDT", fundingAmount: 100, idempotencyKey: "b1" });
    const r = ctx.engine.buy({ userId: ctx.userId, mintAddress: MINT, symbol: "T", priceUsd: 0.3, solPriceUsd: 100, fundingCurrency: "USDT", fundingAmount: 100, idempotencyKey: "b2" });
    // 1000 @ 0.10 + ~333.33 @ 0.30 => avg = 200 / 1333.33 = 0.15
    expect(r.avgEntryPriceUsd).toBeCloseTo(0.15, 6);
    expect(r.positionQuantity).toBeCloseTo(1333.3333, 3);
  });

  it("partial sell keeps the position open with correct remaining quantity and PnL", () => {
    const buy = ctx.engine.buy({ userId: ctx.userId, mintAddress: MINT, symbol: "T", priceUsd: 0.1, solPriceUsd: 100, fundingCurrency: "USDT", fundingAmount: 100, idempotencyKey: "b1" });
    const sell = ctx.engine.sell({
      userId: ctx.userId,
      positionId: buy.positionId,
      quantity: 400,
      priceUsd: 0.2,
      solPriceUsd: 100,
      idempotencyKey: "s1",
    });
    expect(sell.quantitySold).toBeCloseTo(400, 6);
    expect(sell.realisedPnlUsd).toBeCloseTo(40, 6); // 400 * (0.20 - 0.10)
    expect(sell.remainingQuantity).toBeCloseTo(600, 6);
    expect(sell.closed).toBe(false);
    expect(sell.remainingBalance.usdt).toBeCloseTo(980, 6); // 900 + 80 proceeds
    const pos = ctx.engine.getPositionById(ctx.userId, buy.positionId);
    expect(pos?.status).toBe("open");
    expect(pos?.quantity).toBeCloseTo(600, 6);
    expect(pos?.avg_entry_price).toBeCloseTo(0.1, 6); // cost basis unchanged on sell
  });

  it("full sell closes the position and banks total realised PnL", () => {
    const buy = ctx.engine.buy({ userId: ctx.userId, mintAddress: MINT, symbol: "T", priceUsd: 0.1, solPriceUsd: 100, fundingCurrency: "USDT", fundingAmount: 100, idempotencyKey: "b1" });
    ctx.engine.sell({ userId: ctx.userId, positionId: buy.positionId, quantity: 400, priceUsd: 0.2, solPriceUsd: 100, idempotencyKey: "s1" });
    const sell2 = ctx.engine.sell({ userId: ctx.userId, positionId: buy.positionId, fractionPct: 100, priceUsd: 0.2, solPriceUsd: 100, idempotencyKey: "s2" });
    expect(sell2.closed).toBe(true);
    expect(sell2.realisedPnlUsd).toBeCloseTo(60, 6);
    const pos = ctx.engine.getPositionById(ctx.userId, buy.positionId);
    expect(pos?.status).toBe("closed");
    expect(pos?.realised_pnl_usd).toBeCloseTo(100, 6); // 40 + 60
  });

  it("applies simulated fee and slippage", () => {
    const { engine, userId } = freshEngine({ feeBps: 300, slippageBps: 100 });
    const r = engine.buy({
      userId,
      mintAddress: MINT,
      symbol: "T",
      priceUsd: 1,
      solPriceUsd: 100,
      fundingCurrency: "USDT",
      fundingAmount: 100,
      idempotencyKey: "fee-1",
    });
    // fee 3 USDT, net $97, effective price $1.01 => 96.0396 tokens
    expect(r.feeFunding).toBeCloseTo(3, 6);
    expect(r.quantity).toBeCloseTo(97 / 1.01, 4);
    expect(r.effectivePriceUsd).toBeCloseTo(1.01, 6);
  });

  it("rejects buys over the balance and leaves nothing half-written", () => {
    expect(() =>
      ctx.engine.buy({ userId: ctx.userId, mintAddress: MINT, symbol: "T", priceUsd: 0.1, solPriceUsd: 100, fundingCurrency: "USDT", fundingAmount: 2000, idempotencyKey: "big-1" }),
    ).toThrow(InsufficientBalanceError);
    expect(ctx.engine.getBalance(ctx.userId)).toEqual({ sol: 10, usdt: 1000 });
    expect(ctx.engine.getOpenPositions(ctx.userId)).toHaveLength(0);
    expect(ctx.engine.getTradeHistory(ctx.userId)).toHaveLength(0);
  });

  it("rejects invalid amounts and zero prices", () => {
    expect(() =>
      ctx.engine.buy({ userId: ctx.userId, mintAddress: MINT, symbol: "T", priceUsd: 0.1, solPriceUsd: 100, fundingCurrency: "USDT", fundingAmount: 0, idempotencyKey: "z1" }),
    ).toThrow(InvalidTradeError);
    expect(() =>
      ctx.engine.buy({ userId: ctx.userId, mintAddress: MINT, symbol: "T", priceUsd: 0, solPriceUsd: 100, fundingCurrency: "USDT", fundingAmount: 10, idempotencyKey: "z2" }),
    ).toThrow(InvalidTradeError);
  });

  it("duplicate idempotency key returns the original buy, no double debit", () => {
    const args = { userId: ctx.userId, mintAddress: MINT, symbol: "T", priceUsd: 0.1, solPriceUsd: 100, fundingCurrency: "USDT" as const, fundingAmount: 100, idempotencyKey: "dup-1" };
    const first = ctx.engine.buy(args);
    const second = ctx.engine.buy(args);
    expect(second.duplicate).toBe(true);
    expect(second.tradeId).toBe(first.tradeId);
    expect(ctx.engine.getBalance(ctx.userId).usdt).toBeCloseTo(900, 6);
    expect(ctx.engine.getTradeHistory(ctx.userId)).toHaveLength(1);
  });

  it("duplicate sell key does not sell twice", () => {
    const buy = ctx.engine.buy({ userId: ctx.userId, mintAddress: MINT, symbol: "T", priceUsd: 0.1, solPriceUsd: 100, fundingCurrency: "USDT", fundingAmount: 100, idempotencyKey: "b1" });
    const s1 = ctx.engine.sell({ userId: ctx.userId, positionId: buy.positionId, quantity: 500, priceUsd: 0.2, solPriceUsd: 100, idempotencyKey: "dup-sell" });
    const s2 = ctx.engine.sell({ userId: ctx.userId, positionId: buy.positionId, quantity: 500, priceUsd: 0.2, solPriceUsd: 100, idempotencyKey: "dup-sell" });
    expect(s2.duplicate).toBe(true);
    expect(s2.tradeId).toBe(s1.tradeId);
    expect(ctx.engine.getPositionById(ctx.userId, buy.positionId)?.quantity).toBeCloseTo(500, 6);
  });

  it("rejects selling more than held", () => {
    const buy = ctx.engine.buy({ userId: ctx.userId, mintAddress: MINT, symbol: "T", priceUsd: 0.1, solPriceUsd: 100, fundingCurrency: "USDT", fundingAmount: 100, idempotencyKey: "b1" });
    expect(() =>
      ctx.engine.sell({ userId: ctx.userId, positionId: buy.positionId, quantity: 2000, priceUsd: 0.2, solPriceUsd: 100, idempotencyKey: "over-1" }),
    ).toThrow(InvalidTradeError);
    expect(ctx.engine.getPositionById(ctx.userId, buy.positionId)?.quantity).toBeCloseTo(1000, 6);
  });

  it("portfolio values cash + positions and reports unrealised PnL in USD", () => {
    ctx.engine.buy({ userId: ctx.userId, mintAddress: MINT, symbol: "T", priceUsd: 0.1, solPriceUsd: 100, fundingCurrency: "USDT", fundingAmount: 100, idempotencyKey: "b1" });
    const pf = ctx.engine.getPortfolio(ctx.userId, () => 0.2, 100);
    // cash: 10 SOL * $100 + 900 USDT = $1,900; positions: 1000 * $0.20 = $200
    expect(pf.cashUsd).toBeCloseTo(1900, 6);
    expect(pf.positionsValueUsd).toBeCloseTo(200, 6);
    expect(pf.totalValueUsd).toBeCloseTo(2100, 6);
    expect(pf.unrealisedPnlUsd).toBeCloseTo(100, 6);
  });

  it("SOL-funded sell converts proceeds back to SOL", () => {
    const buy = ctx.engine.buy({ userId: ctx.userId, mintAddress: MINT, symbol: "T", priceUsd: 1, solPriceUsd: 100, fundingCurrency: "SOL", fundingAmount: 1, idempotencyKey: "b1" });
    expect(buy.quantity).toBeCloseTo(100, 6);
    const sell = ctx.engine.sell({ userId: ctx.userId, positionId: buy.positionId, fractionPct: 100, priceUsd: 2, solPriceUsd: 100, idempotencyKey: "s1" });
    expect(sell.proceedsFunding).toBeCloseTo(2, 6); // $200 / $100 per SOL
    expect(sell.realisedPnlUsd).toBeCloseTo(100, 6);
    expect(sell.remainingBalance.sol).toBeCloseTo(11, 6);
  });
});
