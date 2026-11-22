import { InlineKeyboard } from "grammy";
import type { UiMode } from "../trading/settings.js";

export const MAIN_MENU_TEXT = [
  "⚡ ZEUS TERMINAL",
  "Solana Trading Terminal",
  "",
  "🟢 Paper Trading: ON",
  "🔴 Live Trading: OFF — Live Trading is DISABLED",
  "",
  "💰 Paper Balance",
  "10 SOL  •  1,000 USDT",
  "",
  "━━━━━━━━━━━━━━━━━━",
  "",
  "Choose an action below 👇",
  "",
  "Buy • Sell • Token Scanner • Portfolio",
  "Open Positions • Wallet Tracker • Trade History",
  "",
  "Paper only. No real money moves here.",
].join("\n");

const SIMPLE_MENU_ACTIONS = [
  "Buy • Sell • Token Scanner • Portfolio",
  "Trading Settings • Help",
];

/** Main menu text for a user's mode. Standard mode is the plain
 * MAIN_MENU_TEXT; Developer Mode adds a badge line so the toggle
 * is visible on the menu itself. When a UI mode is given, a mode line
 * is added too (and Simple Mode lists only its six actions). */
export function mainMenuTextFor(developerMode: boolean, uiMode?: UiMode): string {
  let text = MAIN_MENU_TEXT;
  if (developerMode) {
    text = text.replace(
      "🔴 Live Trading: OFF — Live Trading is DISABLED",
      "🔴 Live Trading: OFF — Live Trading is DISABLED\n🛠️ Developer Mode: ON",
    );
  }
  if (uiMode === "simple") {
    text = text.replace(
      "🔴 Live Trading: OFF — Live Trading is DISABLED",
      "🔴 Live Trading: OFF — Live Trading is DISABLED\n📱 Mode: Simple",
    );
    text = text.replace(
      "Buy • Sell • Token Scanner • Portfolio\nOpen Positions • Wallet Tracker • Trade History",
      SIMPLE_MENU_ACTIONS.join("\n"),
    );
  } else if (uiMode === "advanced") {
    text = text.replace(
      "🔴 Live Trading: OFF — Live Trading is DISABLED",
      "🔴 Live Trading: OFF — Live Trading is DISABLED\n🖥️ Mode: Advanced",
    );
  }
  return text;
}

/** Every screen gets the same footer. Back goes to the previous screen
 * (nav:back), Main Menu always goes home (menu:main), Refresh re-renders
 * the current screen with fresh data (nav:refresh) — it never jumps home. */
export function navKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text("⬅️ Back", "nav:back")
    .text("🏠 Main Menu", "menu:main")
    .text("🔄 Refresh", "nav:refresh");
}

/** Append the Back / Main Menu / Refresh row to an existing keyboard. */
export function withNav(kb: InlineKeyboard): InlineKeyboard {
  return kb.row().text("⬅️ Back", "nav:back").text("🏠 Main Menu", "menu:main").text("🔄 Refresh", "nav:refresh");
}

/**
 * Main menu keyboard for a UI mode.
 * Simple Mode shows only Buy, Sell, Token Scanner, Portfolio,
 * Trading Settings and Help. Advanced (the default) shows the full menu.
 */
export function mainMenuKeyboard(mode: UiMode = "advanced"): InlineKeyboard {
  const kb = new InlineKeyboard()
    .text("🛒 Buy", "menu:buy")
    .text("💰 Sell", "menu:sell")
    .row()
    .text("🔎 Token Scanner", "menu:scanner");
  if (mode === "simple") {
    return kb
      .text("💼 Portfolio", "menu:portfolio")
      .row()
      .text("⚙️ Trading Settings", "menu:settings")
      .text("❓ Help", "menu:help")
      .row()
      .text("🔄 Refresh", "nav:refresh");
  }
  return kb
    .text("🆕 New Pairs", "menu:new-pairs")
    .row()
    .text("🔥 Trending Tokens", "menu:trending")
    .text("💼 Portfolio", "menu:portfolio")
    .row()
    .text("📂 Open Positions", "menu:positions")
    .text("👛 Wallet Tracker", "menu:wallets")
    .row()
    .text("🔬 Research", "menu:research")
    .text("🔍 Search token", "menu:search")
    .row()
    .text("📜 Trade History", "menu:history")
    .text("⚙️ Trading Settings", "menu:settings")
    .row()
    .text("🔧 Scanner Settings", "menu:scanner-settings")
    .text("🛠️ Developer Mode", "menu:developer")
    .row()
    .text("❓ Help", "menu:help")
    .text("🔄 Refresh", "nav:refresh");
}
