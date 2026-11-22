import { describe, expect, it } from "vitest";
import { openTestDatabase } from "../src/db/index.js";
import { PaperTradingEngine } from "../src/trading/paperEngine.js";
import {
  DEFAULT_TRADING_SETTINGS,
  InvalidSettingsError,
  SPEED_PRIORITY_FEE_SOL,
} from "../src/trading/settings.js";
import { formatPreviewText, type TokenPreview } from "../src/analysis/index.js";
import { SPL_TOKEN_PROGRAM } from "../src/providers/rpc.js";
import { PaperTradingService, formatPortfolioText, formatSellReceiptText } from "../src/services/index.js";
import {
  formatBalanceText,
  formatPaperWalletText,
  formatPnlCard,
  formatStatusText,
  formatTradingSettingsText,
} from "../src/services/settings.js";
import { RiskService, formatRiskTriggerNotifyOnlyNotification } from "../src/services/risk.js";
import { mainMenuKeyboard, mainMenuTextFor } from "../src/telegram/mainMenu.js";
import { BOT_COMMANDS, createBot } from "../src/telegram/bot.js";
import type { MarketDataProvider, PairInfo } from "../src/providers/dexscreener.js";
import type { Update } from "grammy";

const SOL = 150;
const MINT = "So11111111111111111111111111111111111111112";
const USER = "7092747764";

function engineWithUser() {
  const db = openTestDatabase();
  const engine = new PaperTradingEngine(db);
  const userId = engine.ensureUser(USER);
  return { db, engine, userId };
}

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

function preview(): TokenPreview {
  return {
    mintAddress: MINT,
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

const portfolioFixture = {
  portfolio: {
    balance: { sol: 10, usdt: 1000 },
    cashUsd: 2500,
    positionsValueUsd: 120,
    totalValueUsd: 2620,
    unrealisedPnlUsd: 12.5,
    realisedPnlUsd: -4.5,
    positions: [
      {
        mint_address: MINT,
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
  sol: { priceUsd: SOL, live: true },
  solLivePriceUsd: SOL,
} as never;

const sellReceiptBase = {
  symbol: "TEST",
  quantitySold: 500,
  effectivePriceUsd: 0.12,
  proceedsFunding: 0.4,
  fundingCurrency: "USDT" as const,
  feeFunding: 0.18,
  feeUsd: 0.18,
  realisedPnlUsd: 10,
  remainingQuantity: 500,
  closed: false,
  remainingBalance: { sol: 10, usdt: 1060 },
  solLivePriceUsd: SOL,
};

describe("trading settings — defaults", () => {
  it("a fresh user gets the documented defaults", () => {
    const { engine, userId } = engineWithUser();
    const s = engine.getTradingSettings(userId);
    expect(s).toEqual(DEFAULT_TRADING_SETTINGS);
    expect(s.speed).toBe("fast");
    expect(s.priority_fee_sol).toBe(0.0015);
    expect(s.tip_sol).toBe(0.0015);
    expect(s.default_buy_amount_sol).toBe(0.5);
    expect(s.buy_slippage_bps).toBe(50);
    expect(s.sell_slippage_bps).toBe(50);
    expect(s.confirm_trades).toBe(true);
    expect(s.pnl_cards).toBe(true);
    expect(s.chart_previews).toBe(true);
    expect(s.sell_protection).toBe(true);
    expect(s.mev_protect).toBe(false);
    expect(s.auto_buy).toBe(false);
    expect(s.auto_sell).toBe(false);
    expect(s.ui_mode).toBe("simple");
  });

  it("the settings screen shows every current value", () => {
    const text = formatTradingSettingsText(DEFAULT_TRADING_SETTINGS, SOL);
    expect(text).toContain("TRADING SETTINGS");
    expect(text).toContain("Mode: Simple");
    expect(text).toContain("Speed: Fast");
    expect(text).toContain("0.0015 SOL");
    expect(text).toContain("Default buy amount: 0.5000 SOL (≈$75.00)");
    expect(text).toContain("Buy slippage: 0.5%");
    expect(text).toContain("Sell slippage: 0.5%");
    expect(text).toContain("Confirm Trades: ON");
    expect(text).toContain("PnL Cards: ON");
    expect(text).toContain("Chart Previews: ON");
    expect(text).toContain("Sell Protection: ON");
    expect(text).toContain("MEV Protect: OFF");
    expect(text).toContain("Auto Buy: OFF");
    expect(text).toContain("Auto Sell: OFF");
    expect(text).toContain("simulated");
  });
});

describe("trading settings — speed presets", () => {
  it("changing speed moves the simulated priority fee to the preset", () => {
    const { engine, userId } = engineWithUser();
    expect(engine.setTradingSettings(userId, { speed: "turbo" }).priority_fee_sol).toBe(
      SPEED_PRIORITY_FEE_SOL.turbo,
    );
    expect(engine.setTradingSettings(userId, { speed: "eco" }).priority_fee_sol).toBe(0.0005);
    expect(engine.setTradingSettings(userId, { speed: "fast" }).priority_fee_sol).toBe(0.0015);
  });

  it("an explicit priority fee wins over the speed preset", () => {
    const { engine, userId } = engineWithUser();
    const s = engine.setTradingSettings(userId, { speed: "turbo", priority_fee_sol: 0.002 });
    expect(s.speed).toBe("turbo");
    expect(s.priority_fee_sol).toBe(0.002);
    // And the fee stays editable on its own afterwards.
    expect(engine.setTradingSettings(userId, { priority_fee_sol: 0.001 }).priority_fee_sol).toBe(0.001);
    expect(engine.getTradingSettings(userId).speed).toBe("turbo");
  });
});

describe("trading settings — validation", () => {
  it("rejects negative, absurd and non-numeric slippage", () => {
    const { engine, userId } = engineWithUser();
    expect(() => engine.setTradingSettings(userId, { buy_slippage_bps: -10 })).toThrow(InvalidSettingsError);
    expect(() => engine.setTradingSettings(userId, { sell_slippage_bps: 501 })).toThrow(InvalidSettingsError);
    expect(() => engine.setTradingSettings(userId, { buy_slippage_bps: Number.NaN })).toThrow(
      InvalidSettingsError,
    );
    expect(() => engine.setTradingSettings(userId, { buy_slippage_bps: 0.5 })).toThrow(InvalidSettingsError);
    // 0% and 5% are the accepted edges.
    expect(engine.setTradingSettings(userId, { buy_slippage_bps: 0 }).buy_slippage_bps).toBe(0);
    expect(engine.setTradingSettings(userId, { buy_slippage_bps: 500 }).buy_slippage_bps).toBe(500);
  });

  it("rejects bad priority fee, tip and default buy amount", () => {
    const { engine, userId } = engineWithUser();
    expect(() => engine.setTradingSettings(userId, { priority_fee_sol: -0.001 })).toThrow(
      "between 0 and 0.1 SOL",
    );
    expect(() => engine.setTradingSettings(userId, { priority_fee_sol: 0.5 })).toThrow(
      "between 0 and 0.1 SOL",
    );
    expect(() => engine.setTradingSettings(userId, { tip_sol: 1 })).toThrow("between 0 and 0.1 SOL");
    expect(() => engine.setTradingSettings(userId, { default_buy_amount_sol: 0.3 })).toThrow(
      "one of 0.1 / 0.5 / 1 / 2 / 5 / 10 SOL",
    );
    expect(engine.setTradingSettings(userId, { default_buy_amount_sol: 2 }).default_buy_amount_sol).toBe(2);
  });

  it("rejects unknown speed and mode values", () => {
    const { engine, userId } = engineWithUser();
    expect(() => engine.setTradingSettings(userId, { speed: "hyper" as never })).toThrow(
      "Fast, Turbo or Eco",
    );
    expect(() => engine.setTradingSettings(userId, { ui_mode: "pro" as never })).toThrow(
      "Simple or Advanced",
    );
  });

  it("a rejected patch leaves the stored settings untouched", () => {
    const { engine, userId } = engineWithUser();
    engine.setTradingSettings(userId, { buy_slippage_bps: 25 });
    expect(() => engine.setTradingSettings(userId, { buy_slippage_bps: 9999 })).toThrow();
    expect(engine.getTradingSettings(userId).buy_slippage_bps).toBe(25);
  });
});

describe("trading settings — toggle persistence", () => {
  it("round-trips every toggle and the mode, leaving the rest alone", () => {
    const { engine, userId } = engineWithUser();
    const s = engine.setTradingSettings(userId, {
      confirm_trades: false,
      pnl_cards: false,
      chart_previews: false,
      sell_protection: false,
      mev_protect: true,
      auto_buy: true,
      auto_sell: true,
      ui_mode: "advanced",
    });
    expect(s.confirm_trades).toBe(false);
    expect(s.pnl_cards).toBe(false);
    expect(s.chart_previews).toBe(false);
    expect(s.sell_protection).toBe(false);
    expect(s.mev_protect).toBe(true);
    expect(s.auto_buy).toBe(true);
    expect(s.auto_sell).toBe(true);
    expect(s.ui_mode).toBe("advanced");
    // Untouched fields kept their defaults.
    expect(s.speed).toBe("fast");
    expect(s.buy_slippage_bps).toBe(50);
    const again = engine.getTradingSettings(userId);
    expect(again).toEqual(s);
  });
});

describe("trading settings — effective slippage", () => {
  it("the user's slippage caps the engine default, never raises it", () => {
    const { engine, userId } = engineWithUser();
    expect(engine.effectiveSlippageBps(userId, "buy")).toBe(50);
    engine.setTradingSettings(userId, { buy_slippage_bps: 10 });
    expect(engine.effectiveSlippageBps(userId, "buy")).toBe(10);
    engine.setTradingSettings(userId, { buy_slippage_bps: 200 });
    expect(engine.effectiveSlippageBps(userId, "buy")).toBe(50);
    engine.setTradingSettings(userId, { sell_slippage_bps: 25 });
    expect(engine.effectiveSlippageBps(userId, "sell")).toBe(25);
  });

  it("a service buy uses the capped slippage in its fill price", async () => {
    const { db, engine, userId } = engineWithUser();
    const market = fakeMarket(new Map([[MINT, 1]]));
    const service = new PaperTradingService({ db, market, rpc: null, solPriceFallbackUsd: SOL });
    // Default 50 bps → $1.00 × 1.005.
    const first = await service.buyForTelegram({
      telegramId: USER,
      mintAddress: MINT,
      fundingCurrency: "USDT",
      fundingAmount: 100,
      idempotencyKey: "slip-default",
    });
    expect(first.result.effectivePriceUsd).toBeCloseTo(1.005, 6);
    // Tighten the cap to 10 bps → $1.00 × 1.001.
    engine.setTradingSettings(userId, { buy_slippage_bps: 10 });
    const second = await service.buyForTelegram({
      telegramId: USER,
      mintAddress: MINT,
      fundingCurrency: "USDT",
      fundingAmount: 100,
      idempotencyKey: "slip-tight",
    });
    expect(second.result.effectivePriceUsd).toBeCloseTo(1.001, 6);
  });
});

describe("Simple vs Advanced mode — menu contents", () => {
  it("Simple Mode shows only Buy, Sell, Token Scanner, Portfolio, Trading Settings, Help", () => {
    const raw = JSON.stringify(mainMenuKeyboard("simple").inline_keyboard);
    for (const cb of ["menu:buy", "menu:sell", "menu:scanner", "menu:portfolio", "menu:settings", "menu:help"]) {
      expect(raw).toContain(cb);
    }
    for (const cb of [
      "menu:new-pairs",
      "menu:trending",
      "menu:positions",
      "menu:wallets",
      "menu:history",
      "menu:scanner-settings",
      "menu:developer",
    ]) {
      expect(raw).not.toContain(cb);
    }
  });

  it("Advanced Mode (the default) shows the full menu", () => {
    const raw = JSON.stringify(mainMenuKeyboard().inline_keyboard);
    for (const cb of [
      "menu:buy",
      "menu:sell",
      "menu:scanner",
      "menu:new-pairs",
      "menu:trending",
      "menu:portfolio",
      "menu:positions",
      "menu:wallets",
      "menu:history",
      "menu:settings",
      "menu:scanner-settings",
      "menu:developer",
      "menu:help",
    ]) {
      expect(raw).toContain(cb);
    }
  });

  it("menu text carries the mode line, and the default text is unchanged", () => {
    expect(mainMenuTextFor(false, "simple")).toContain("📱 Mode: Simple");
    expect(mainMenuTextFor(false, "simple")).not.toContain("Open Positions");
    expect(mainMenuTextFor(false, "advanced")).toContain("🖥️ Mode: Advanced");
    expect(mainMenuTextFor(true, "advanced")).toContain("🛠️ Developer Mode: ON");
  });
});

describe("PnL Cards — rendering on/off", () => {
  it("the sell receipt includes a PnL Card when ON with a known entry price", () => {
    const text = formatSellReceiptText({ ...sellReceiptBase, entryPriceUsd: 0.1, pnlCard: true });
    expect(text).toContain("📇 PnL CARD — TEST");
    expect(text).toContain("Entry: $0.1000");
    expect(text).toContain("Exit: $0.1200");
    expect(text).toContain("🟢 +$10.00 (≈+0.0667 SOL)");
    expect(text).toContain("(+20.0%)");
  });

  it("the sell receipt omits the card when OFF, or when the entry price is unknown", () => {
    expect(
      formatSellReceiptText({ ...sellReceiptBase, entryPriceUsd: 0.1, pnlCard: false }),
    ).not.toContain("PnL CARD");
    expect(formatSellReceiptText({ ...sellReceiptBase })).not.toContain("PnL CARD");
    // The realised PnL line itself is still there.
    expect(
      formatSellReceiptText({ ...sellReceiptBase, entryPriceUsd: 0.1, pnlCard: false }),
    ).toContain("Realised PnL: 🟢 +$10.00");
  });

  it("the portfolio includes a PnL Card per position when ON, and omits it when OFF", () => {
    const on = formatPortfolioText(portfolioFixture, { pnlCards: true });
    expect(on).toContain("📇 PnL CARD — TEST");
    expect(on).toContain("Entry: $0.001000");
    expect(on).toContain("Now: $0.001200");
    expect(on).toContain("🟢 +$0.20 (≈+0.001333 SOL)");
    expect(on).toContain("(+20.0%)");
    const off = formatPortfolioText(portfolioFixture, { pnlCards: false });
    expect(off).not.toContain("PnL CARD");
    expect(off).toContain("TEST");
  });

  it("formatPnlCard shows entry vs exit, PnL in SOL and USDT, and PnL %", () => {
    const text = formatPnlCard({
      symbol: "TEST",
      entryPriceUsd: 1,
      exitPriceUsd: 0.9,
      exitLabel: "Exit",
      pnlUsd: -10,
      pnlPct: -10,
      solLivePriceUsd: SOL,
    });
    expect(text).toContain("📇 PnL CARD — TEST");
    expect(text).toContain("Entry: $1.0000  •  Exit: $0.9000");
    expect(text).toContain("🔴 -$10.00 (≈-0.0667 SOL)");
    expect(text).toContain("(-10.0%)");
  });
});

describe("Chart Previews — token preview on/off", () => {
  it("shows the momentum/activity block by default", () => {
    expect(formatPreviewText(preview())).toContain("📊 MOMENTUM & ACTIVITY");
  });

  it("omits the momentum/activity block when OFF, keeping Market / Security / Score", () => {
    const text = formatPreviewText(preview(), { chartPreviews: false });
    expect(text).not.toContain("MOMENTUM & ACTIVITY");
    expect(text).toContain("📈 MARKET");
    expect(text).toContain("🔒 SECURITY");
    expect(text).toContain("SCORE: 77/100");
  });
});

describe("Auto Sell — notify-only when OFF", () => {
  function setup(price: number) {
    const { db, engine, userId } = engineWithUser();
    const bought = engine.buy({
      userId,
      mintAddress: MINT,
      symbol: "TST",
      priceUsd: 1,
      solPriceUsd: SOL,
      fundingCurrency: "USDT",
      fundingAmount: 100,
      idempotencyKey: `buy-auto-${Math.random()}`,
    });
    engine.setPositionRiskRule(userId, bought.positionId, { stopLossPct: 10 });
    const service = new RiskService({ db, market: fakeMarket(new Map([[MINT, price]])), engine, checkDelayMs: 0 });
    return { db, engine, userId, bought, service };
  }

  it("OFF (default): the rule fires once, notifies, and does NOT sell", async () => {
    const { engine, userId, bought, service } = setup(0.85);
    expect(engine.getTradingSettings(userId).auto_sell).toBe(false);
    const notes: { tid: string; text: string }[] = [];
    const summary = await service.checkOnce(async (tid, text) => notes.push({ tid, text }));
    expect(summary.triggered).toBe(1);
    expect(summary.notifyOnly).toBe(1);
    expect(summary.notified).toBe(1);
    expect(notes).toHaveLength(1);
    expect(notes[0].tid).toBe(USER);
    expect(notes[0].text).toContain("STOP LOSS");
    expect(notes[0].text).toContain("NOT EXECUTED");
    expect(notes[0].text).toContain("Auto Sell is OFF — no simulated sell was made.");
    expect(notes[0].text).toContain("NOT a guaranteed fill");
    // Position untouched, rule spent (fires once).
    expect(engine.getPositionById(userId, bought.positionId)?.status).toBe("open");
    expect(engine.getPositionRiskRule(bought.positionId)?.status).toBe("triggered");
    expect((await service.checkOnce()).triggered).toBe(0);
  });

  it("ON: the same trigger executes the simulated sell", async () => {
    const { engine, userId, bought, service } = setup(0.85);
    engine.setTradingSettings(userId, { auto_sell: true });
    const notes: { tid: string; text: string }[] = [];
    const summary = await service.checkOnce(async (tid, text) => notes.push({ tid, text }));
    expect(summary.triggered).toBe(1);
    expect(summary.notifyOnly).toBe(0);
    expect(notes[0].text).toContain("STOP LOSS");
    expect(notes[0].text).not.toContain("NOT EXECUTED");
    expect(engine.getPositionById(userId, bought.positionId)?.status).toBe("closed");
  });

  it("the notify-only message is a plain, honest alert", () => {
    const text = formatRiskTriggerNotifyOnlyNotification({
      symbol: "TST",
      kind: "stop_loss",
      triggerPriceUsd: 0.9,
      currentPriceUsd: 0.85,
      sellPct: 100,
    });
    expect(text).toContain("would have sold 100%");
    expect(text).toContain("Trigger: $0.9000");
    expect(text).toContain("Price now: $0.8500");
    expect(text).toContain("Turn Auto Sell ON");
  });
});

describe("persistent Telegram menu — commands", () => {
  it("registers exactly the twelve commands, in order", () => {
    expect(BOT_COMMANDS.map((c) => c.command)).toEqual([
      "start",
      "help",
      "status",
      "wallet",
      "balance",
      "positions",
      "history",
      "settings",
      "search",
      "live",
      "agent",
      "miniapp",
    ]);
    for (const c of BOT_COMMANDS) {
      expect(c.description.length).toBeGreaterThan(0);
    }
  });

  it("/status shows Paper ON, Live OFF, modes and the paper balance", () => {
    const text = formatStatusText({
      developerMode: false,
      uiMode: "simple",
      balance: { sol: 10, usdt: 1000 },
      solLivePriceUsd: SOL,
    });
    expect(text).toContain("📊 STATUS");
    expect(text).toContain("🟢 Paper Trading: ON");
    expect(text).toContain("🔴 Live Trading: OFF");
    expect(text).toContain("Developer Mode: OFF");
    expect(text).toContain("Mode: Simple");
    expect(text).toContain("10.0000 SOL (≈$1,500.00)");
    expect(text).toContain("1,000.00 USDT (≈6.6667 SOL)");
  });

  it("/wallet shows paper balances and states live wallets do not exist — no keys", () => {
    const text = formatPaperWalletText({ sol: 10, usdt: 1000 }, SOL);
    expect(text).toContain("👛 WALLET");
    expect(text).toContain("10.0000 SOL (≈$1,500.00)");
    expect(text).toContain("Live wallets do not exist yet");
    expect(text).toContain("no private keys");
    expect(text).toContain("Never share a");
  });

  it("/balance shows cash in SOL and USDT", () => {
    const text = formatBalanceText({ sol: 10, usdt: 1000 }, SOL);
    expect(text).toContain("💰 BALANCE");
    expect(text).toContain("SOL:  10.0000 SOL (≈$1,500.00)");
    expect(text).toContain("USDT: $1,000.00 (≈6.6667 SOL)");
    expect(text).toContain("Cash value: $2,500.00 (≈16.6667 SOL)");
  });
});

/** Run one bot command through grammY with the Telegram API stubbed out,
 * and return the sendMessage payloads the handler produced. */
async function runCommand(
  service: PaperTradingService,
  text: string,
): Promise<{ text: string; replyMarkup: unknown }[]> {
  const bot = createBot("test-token", { service });
  const calls: { url: string; body: string }[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: unknown, init?: { body?: unknown }) => {
    const urlStr = String(url);
    calls.push({ url: urlStr, body: String(init?.body ?? "") });
    // grammY's bot.init() calls getMe — answer with a bot identity.
    const result = urlStr.includes("/getMe")
      ? { id: 9126351426, is_bot: true, first_name: "Zeus Terminal", username: "ZeusTerminalBot" }
      : { message_id: 1, date: 1, chat: { id: 7092747764, type: "private" }, text: "ok" };
    return new Response(JSON.stringify({ ok: true, result }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  try {
    await bot.init();
    const update = {
      update_id: 1,
      message: {
        message_id: 1,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 7092747764, type: "private" as const, first_name: "Test" },
        from: { id: 7092747764, is_bot: false, first_name: "Test" },
        text,
        entities: [{ type: "bot_command" as const, offset: 0, length: text.length }],
      },
    } as unknown as Update;
    await bot.handleUpdate(update);
  } finally {
    globalThis.fetch = realFetch;
  }
  return calls
    .filter((c) => c.url.includes("/sendMessage"))
    .map((c) => {
      const payload = JSON.parse(c.body) as { text: string; reply_markup?: unknown };
      return { text: payload.text, replyMarkup: payload.reply_markup };
    });
}

describe("bot command handlers — /status and /wallet over a stubbed API", () => {
  function serviceWithBalance() {
    const { db } = engineWithUser();
    return new PaperTradingService({
      db,
      market: fakeMarket(new Map()),
      rpc: null,
      solPriceFallbackUsd: SOL,
    });
  }

  it("/status replies with the status card", async () => {
    const sent = await runCommand(serviceWithBalance(), "/status");
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toContain("📊 STATUS");
    expect(sent[0].text).toContain("🟢 Paper Trading: ON");
    expect(sent[0].text).toContain("🔴 Live Trading: OFF");
    expect(sent[0].text).toContain("Mode: Simple");
    expect(sent[0].text).toContain("10.0000 SOL");
  });

  it("/wallet replies with the paper wallet card and no keys", async () => {
    const sent = await runCommand(serviceWithBalance(), "/wallet");
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toContain("👛 WALLET");
    expect(sent[0].text).toContain("Live wallets do not exist yet");
    expect(sent[0].text).toContain("no private keys");
    expect(sent[0].text).not.toMatch(/0x[0-9a-f]{32,}|[A-Za-z0-9]{32,}.*seed/i);
  });

  it("/balance replies with the balance card", async () => {
    const sent = await runCommand(serviceWithBalance(), "/balance");
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toContain("💰 BALANCE");
    expect(sent[0].text).toContain("10.0000 SOL");
  });
});
