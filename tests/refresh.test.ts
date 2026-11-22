import { describe, expect, it } from "vitest";
import { openTestDatabase } from "../src/db/index.js";
import { PaperTradingEngine } from "../src/trading/paperEngine.js";
import { PaperTradingService } from "../src/services/index.js";
import { ScannerService } from "../src/scanner/index.js";
import { navKeyboard, withNav, mainMenuKeyboard } from "../src/telegram/mainMenu.js";
import { createBot } from "../src/telegram/bot.js";
import type { MarketDataProvider, PairInfo, TokenDiscoveryProvider } from "../src/providers/dexscreener.js";
import type { Update } from "grammy";
import { InlineKeyboard } from "grammy";

const USER = 7092747764;
const MINT = "So11111111111111111111111111111111111111112";

function fakeMarket(): MarketDataProvider {
  return {
    async getPairByMint(mint: string): Promise<PairInfo | null> {
      return {
        mintAddress: mint,
        chainId: "solana",
        symbol: "TST",
        name: "Test",
        priceUsd: 0.001,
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
      return 150;
    },
  };
}

function fakeDiscovery(): TokenDiscoveryProvider {
  const base = fakeMarket();
  return {
    ...base,
    getLatestTokenProfiles: async () => [{ tokenAddress: MINT, chainId: "solana" }],
    getTopBoostedTokens: async () => [],
  };
}

describe("Refresh button — present on every screen", () => {
  it("navKeyboard and withNav both carry Back, Main Menu and Refresh", () => {
    const nav = JSON.stringify(navKeyboard().inline_keyboard);
    expect(nav).toContain("nav:back");
    expect(nav).toContain("menu:main");
    expect(nav).toContain("nav:refresh");
    expect(nav).toContain("🔄 Refresh");
    const kb = withNav(new InlineKeyboard().text("X", "x"));
    const raw = JSON.stringify(kb.inline_keyboard);
    expect(raw).toContain("⬅️ Back");
    expect(raw).toContain("🏠 Main Menu");
    expect(raw).toContain("🔄 Refresh");
  });

  it("the main menu carries Refresh in both Simple and Advanced mode", () => {
    expect(JSON.stringify(mainMenuKeyboard("simple").inline_keyboard)).toContain("nav:refresh");
    expect(JSON.stringify(mainMenuKeyboard("advanced").inline_keyboard)).toContain("nav:refresh");
  });
});

/**
 * Drive bot updates through grammY with the Telegram API stubbed out.
 * `calls` records every API method in order, so tests can assert the
 * callback was answered BEFORE any message edit happened.
 */
async function driveUpdates(
  updates: Update[],
): Promise<{ method: string; body: string }[]> {
  const db = openTestDatabase();
  const engine = new PaperTradingEngine(db);
  engine.ensureUser(String(USER));
  const service = new PaperTradingService({
    db,
    market: fakeMarket(),
    rpc: null,
    solPriceFallbackUsd: 150,
  });
  const scanner = new ScannerService(db, fakeDiscovery());
  const bot = createBot("test-token", { service, scanner });
  const calls: { method: string; body: string }[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: unknown, init?: { body?: unknown }) => {
    const urlStr = String(url);
    const method = urlStr.split("/").pop() ?? urlStr;
    calls.push({ method, body: String(init?.body ?? "") });
    const result = urlStr.includes("/getMe")
      ? { id: 9126351426, is_bot: true, first_name: "Zeus Terminal", username: "ZeusTerminalBot" }
      : { message_id: 1, date: 1, chat: { id: USER, type: "private" }, text: "ok" };
    return new Response(JSON.stringify({ ok: true, result }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  try {
    await bot.init();
    for (const update of updates) {
      await bot.handleUpdate(update);
    }
  } finally {
    globalThis.fetch = realFetch;
  }
  return calls;
}

function commandUpdate(text: string, updateId = 1): Update {
  return {
    update_id: updateId,
    message: {
      message_id: 1,
      date: Math.floor(Date.now() / 1000),
      chat: { id: USER, type: "private" as const, first_name: "Test" },
      from: { id: USER, is_bot: false, first_name: "Test" },
      text,
      entities: [{ type: "bot_command" as const, offset: 0, length: text.length }],
    },
  } as unknown as Update;
}

function callbackUpdate(data: string, updateId = 2): Update {
  return {
    update_id: updateId,
    callback_query: {
      id: `cb-${updateId}`,
      from: { id: USER, is_bot: false, first_name: "Test" },
      message: {
        message_id: 10,
        date: Math.floor(Date.now() / 1000),
        chat: { id: USER, type: "private" as const, first_name: "Test" },
        text: "menu",
      },
      data,
    },
  } as unknown as Update;
}

describe("responsiveness — callback answered before any work", () => {
  it("answers the callback before editing the message", async () => {
    const calls = await driveUpdates([commandUpdate("/start", 1), callbackUpdate("menu:portfolio", 2)]);
    const answerIdx = calls.findIndex((c) => c.method === "answerCallbackQuery");
    const editIdx = calls.findIndex((c) => c.method === "editMessageText");
    expect(answerIdx).toBeGreaterThanOrEqual(0);
    expect(editIdx).toBeGreaterThanOrEqual(0);
    expect(answerIdx).toBeLessThan(editIdx);
  });

  it("answers the callback before a slow scan runs", async () => {
    const calls = await driveUpdates([callbackUpdate("scanf:go:all", 2)]);
    const answerIdx = calls.findIndex((c) => c.method === "answerCallbackQuery");
    const editIdx = calls.findIndex((c) => c.method === "editMessageText");
    expect(answerIdx).toBeGreaterThanOrEqual(0);
    expect(editIdx).toBeGreaterThanOrEqual(0);
    expect(answerIdx).toBeLessThan(editIdx);
  });
});

describe("Refresh button — re-renders the current screen", () => {
  it("nav:refresh on the main menu re-renders the menu (not a new message)", async () => {
    const calls = await driveUpdates([
      commandUpdate("/start", 1),
      callbackUpdate("nav:refresh", 2),
    ]);
    const edits = calls.filter((c) => c.method === "editMessageText");
    expect(edits.length).toBeGreaterThanOrEqual(1);
    const last = JSON.parse(edits[edits.length - 1].body) as { text: string };
    expect(last.text).toContain("ZEUS TERMINAL");
    // Refresh edits the same message — it does not send a new one.
    const sends = calls.filter((c) => c.method === "sendMessage");
    expect(sends).toHaveLength(1); // only the original /start reply
  });

  it("nav:refresh on a scanner list re-renders the list with fresh data", async () => {
    const calls = await driveUpdates([
      callbackUpdate("menu:scanner", 2),
      callbackUpdate("scanf:go:all", 3),
      callbackUpdate("nav:refresh", 4),
    ]);
    const edits = calls.filter((c) => c.method === "editMessageText");
    expect(edits.length).toBeGreaterThanOrEqual(1);
    const last = JSON.parse(edits[edits.length - 1].body) as { text: string };
    expect(last.text).toContain("TOKEN SCANNER");
    expect(last.text).toContain("Last updated");
  });

  it("the filter screen opens from the menu and Scan runs", async () => {
    const calls = await driveUpdates([callbackUpdate("menu:scanner", 2)]);
    const edits = calls.filter((c) => c.method === "editMessageText");
    expect(edits.length).toBeGreaterThanOrEqual(1);
    const last = JSON.parse(edits[edits.length - 1].body) as { text: string; reply_markup?: unknown };
    expect(last.text).toContain("FILTERS");
    expect(last.text).toContain("Chain: Solana");
    const kb = JSON.stringify(last.reply_markup ?? "");
    expect(kb).toContain("scanf:chain:all:solana");
    expect(kb).toContain("scanf:tf:all:1h");
    expect(kb).toContain("scanf:dex:all:raydium");
    expect(kb).toContain("scanf:go:all");
  });
});
