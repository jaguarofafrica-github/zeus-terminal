/**
 * Trojan-style Trading Settings — Telegram text rendering (paper only).
 * Pure formatting, no I/O. Every row shows its current value.
 * Dual-currency (SOL + USDT) on all amounts, as elsewhere in Zeus.
 */
import type { PaperBalance } from "../trading/paperEngine.js";
import {
  SPEED_LABEL,
  type TradingSettings,
  type TradingSettingsToggle,
  type UiMode,
} from "../trading/settings.js";
import {
  DIVIDER,
  fmtPnlDual,
  fmtPrice,
  fmtSolAmount,
  fmtSolWithUsd,
  fmtUsdExact,
  fmtUsdWithSol,
  usdToSol,
} from "../utils/format.js";

export function toggleLabel(field: TradingSettingsToggle): string {
  switch (field) {
    case "confirm_trades":
      return "Confirm Trades";
    case "pnl_cards":
      return "PnL Cards";
    case "chart_previews":
      return "Chart Previews";
    case "sell_protection":
      return "Sell Protection";
    case "mev_protect":
      return "MEV Protect";
    case "auto_buy":
      return "Auto Buy";
    case "auto_sell":
      return "Auto Sell";
  }
}

export function toggleHint(field: TradingSettingsToggle): string {
  switch (field) {
    case "confirm_trades":
      return "OFF skips the buy confirm screen";
    case "pnl_cards":
      return "OFF hides the PnL Card block";
    case "chart_previews":
      return "OFF hides the momentum block in previews";
    case "sell_protection":
      return "selling over 75% needs an extra tap";
    case "mev_protect":
      return "simulated — no effect on paper fills";
    case "auto_buy":
      return "paper only — no auto buys run yet";
    case "auto_sell":
      return "ON lets risk triggers sell; OFF notifies only";
  }
}

const onOff = (v: boolean): string => (v ? "ON ✅" : "OFF");

/** The Trading Settings screen — every row shows its current value. */
export function formatTradingSettingsText(s: TradingSettings, solPriceUsd: number | null): string {
  const feeLine = (label: string, v: number) =>
    `${label}: ${fmtSolWithUsd(v, solPriceUsd)}  (simulated)`;
  const lines = [
    `⚡ ZEUS TERMINAL`,
    `⚙️ TRADING SETTINGS`,
    DIVIDER,
    ``,
    `📱 Mode: ${s.ui_mode === "simple" ? "Simple" : "Advanced"} — tap below to switch`,
    ``,
    `⚡ Speed: ${SPEED_LABEL[s.speed]}  (simulated priority fee ${s.priority_fee_sol} SOL)`,
    feeLine(`Priority fee`, s.priority_fee_sol),
    feeLine(`Tip`, s.tip_sol),
    ``,
    `Default buy amount: ${fmtSolWithUsd(s.default_buy_amount_sol, solPriceUsd)}`,
    `Buy slippage: ${(s.buy_slippage_bps / 100).toFixed(2).replace(/\.?0+$/, "")}%  (caps simulated slippage)`,
    `Sell slippage: ${(s.sell_slippage_bps / 100).toFixed(2).replace(/\.?0+$/, "")}%  (caps simulated slippage)`,
    ``,
    DIVIDER,
    ``,
  ];
  for (const field of [
    "confirm_trades",
    "pnl_cards",
    "chart_previews",
    "sell_protection",
    "mev_protect",
    "auto_buy",
    "auto_sell",
  ] as const) {
    lines.push(`${toggleLabel(field)}: ${onOff(s[field])} — ${toggleHint(field)}`);
  }
  lines.push(
    ``,
    DIVIDER,
    ``,
    `Speed, priority fee and tip are simulated only —`,
    `the paper engine never charges them and never`,
    `sends a real transaction. Slippage caps the`,
    `simulated fill; your Phase 6 max-slippage cap`,
    `still applies on top.`,
    ``,
    `Tap a row below to change it. Risk limits live`,
    `under 🛡️ Risk limits.`,
  );
  return lines.join("\n");
}

export interface PnlCardData {
  symbol: string;
  entryPriceUsd: number;
  /** Exit price for a sell, current price for an open position. */
  exitPriceUsd: number;
  exitLabel?: "Exit" | "Now";
  /** PnL in USD (realised for a sell, unrealised for a position). */
  pnlUsd: number;
  /** PnL as % of cost basis, or null when it cannot be computed. */
  pnlPct: number | null;
  /** Live-only SOL rate; null → the SOL side is UNKNOWN. */
  solLivePriceUsd: number | null;
}

/** Compact PnL Card block — token, entry vs exit, PnL in SOL and USDT, PnL %. */
export function formatPnlCard(d: PnlCardData): string {
  const exitLabel = d.exitLabel ?? "Exit";
  const pct = d.pnlPct !== null && Number.isFinite(d.pnlPct) ? `  (${d.pnlPct >= 0 ? "+" : ""}${d.pnlPct.toFixed(1)}%)` : "";
  return [
    `📇 PnL CARD — ${d.symbol}`,
    `Entry: ${fmtPrice(d.entryPriceUsd)}  •  ${exitLabel}: ${fmtPrice(d.exitPriceUsd)}`,
    `PnL: ${fmtPnlDual(d.pnlUsd, d.solLivePriceUsd)}${pct}`,
  ].join("\n");
}

export interface StatusData {
  developerMode: boolean;
  uiMode: UiMode;
  balance: PaperBalance;
  /** Live-only SOL rate; null → the SOL side is UNKNOWN. */
  solLivePriceUsd: number | null;
}

/** /status — bot status card: Paper ON, Live OFF, modes, paper balance. */
export function formatStatusText(d: StatusData): string {
  const rate = d.solLivePriceUsd;
  return [
    `⚡ ZEUS TERMINAL`,
    `📊 STATUS`,
    DIVIDER,
    ``,
    `🟢 Paper Trading: ON`,
    `🔴 Live Trading: OFF — Live Trading is DISABLED`,
    `🛠️ Developer Mode: ${d.developerMode ? "ON" : "OFF"}`,
    `📱 Mode: ${d.uiMode === "simple" ? "Simple" : "Advanced"}`,
    ``,
    `💰 Paper Balance`,
    `${fmtSolWithUsd(d.balance.sol, rate)}`,
    `${fmtUsdExact(d.balance.usdt)} USDT${rate === null ? " (SOL UNKNOWN)" : ` (≈${fmtSolAmount(usdToSol(d.balance.usdt, rate))})`}`,
    rate !== null ? `SOL: $${rate.toFixed(2)} (live)` : `SOL: UNKNOWN — live SOL price unavailable`,
    ``,
    `Paper only. No real money moves here.`,
  ].join("\n");
}

/** /balance — paper balances only, in SOL and USDT. */
export function formatBalanceText(balance: PaperBalance, solPriceUsd: number | null): string {
  const rate = solPriceUsd;
  const cashUsd = rate !== null ? balance.sol * rate + balance.usdt : null;
  return [
    `⚡ ZEUS TERMINAL`,
    `💰 BALANCE  —  Paper Trading`,
    DIVIDER,
    ``,
    `SOL:  ${fmtSolWithUsd(balance.sol, rate)}`,
    `USDT: ${fmtUsdExact(balance.usdt)}${rate === null ? " (SOL UNKNOWN)" : ` (≈${fmtSolAmount(usdToSol(balance.usdt, rate))})`}`,
    cashUsd !== null && rate !== null
      ? `Cash value: ${fmtUsdWithSol(cashUsd, rate)}  (SOL $${rate.toFixed(2)} — live)`
      : `Cash value: UNKNOWN in USDT — SOL price unavailable`,
    ``,
    `Paper only. No real money moves here.`,
  ].join("\n");
}

/** /wallet — paper wallet balances. Zeus has no live wallets: no private
 * keys exist, none are ever shown, and no seed phrase should ever be shared. */
export function formatPaperWalletText(balance: PaperBalance, solPriceUsd: number | null): string {
  const rate = solPriceUsd;
  return [
    `⚡ ZEUS TERMINAL`,
    `👛 WALLET  —  Paper`,
    DIVIDER,
    ``,
    `Paper wallet balances:`,
    `${fmtSolWithUsd(balance.sol, rate)}`,
    `${fmtUsdExact(balance.usdt)} USDT${rate === null ? " (SOL UNKNOWN)" : ` (≈${fmtSolAmount(usdToSol(balance.usdt, rate))})`}`,
    ``,
    `Live wallets do not exist yet — Zeus is paper-only.`,
    `There are no private keys or seed phrases here,`,
    `and Zeus will never ask for one. Never share a`,
    `seed phrase or private key with anyone.`,
  ].join("\n");
}
