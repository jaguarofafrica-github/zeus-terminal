import { describe, expect, it } from "vitest";
import { MAIN_MENU_TEXT } from "../src/telegram/mainMenu.js";
import { loadConfig } from "../src/config/index.js";
import { defaultPaperBalance } from "../src/trading/paperEngine.js";
import { isPlausibleSolanaMint } from "../src/security/index.js";

describe("Zeus Phase 1 smoke", () => {
  it("main menu lists the core features", () => {
    for (const item of [
      "Buy",
      "Sell",
      "Token Scanner",
      "Portfolio",
      "Open Positions",
      "Wallet Tracker",
      "Trade History",
    ]) {
      expect(MAIN_MENU_TEXT).toContain(item);
    }
    expect(MAIN_MENU_TEXT).toContain("Live Trading is DISABLED");
  });

  it("live trading cannot be enabled", () => {
    expect(() =>
      loadConfig({
        ...process.env,
        LIVE_TRADING_ENABLED: "true",
        TELEGRAM_BOT_TOKEN: "",
      }),
    ).toThrow(/not allowed/i);
  });

  it("paper defaults are 10 SOL + 1,000 USDT", () => {
    expect(defaultPaperBalance()).toEqual({ sol: 10, usdt: 1000 });
  });

  it("rejects an obviously invalid mint address", () => {
    expect(isPlausibleSolanaMint("not-a-mint")).toBe(false);
    expect(isPlausibleSolanaMint("So11111111111111111111111111111111111111112")).toBe(true);
  });
});
