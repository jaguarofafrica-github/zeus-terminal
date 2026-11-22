/**
 * Phase 7 — Live Trading service (DEVNET ONLY).
 *
 * Telegram-facing layer for live trading: menu/wallet/portfolio text,
 * confirm + receipt text, and the 60s live risk-trigger checker.
 * Phase 6 risk rules apply to live positions too: with Auto Sell ON a
 * triggered rule executes a REAL devnet sell; with Auto Sell OFF it
 * only notifies — the same rule as paper. A rule fires at most once:
 * marked 'triggered' BEFORE the sell, re-armed if the sell fails.
 *
 * Every screen this service formats carries the LIVE banner: real
 * transactions on devnet test SOL (no real value), with the signature
 * and a Solscan devnet link on every receipt.
 */
import { randomUUID } from "node:crypto";
import type { ZeusDatabase } from "../db/index.js";
import {
  LiveEngine,
  MAX_DAILY_LIVE_SPEND_USD,
  MAX_LIVE_POSITION_USD,
  MAX_OPEN_LIVE_POSITIONS,
  type LiveBuyResult,
  type LivePosition,
  type LiveSellResult,
  type LiveTrade,
  type LiveWallet,
} from "../trading/liveEngine.js";
import type { PaperTradingEngine } from "../trading/paperEngine.js";
import {
  evaluateRiskRule,
  triggerLabel,
  type TriggerKind,
} from "../trading/risk.js";
import { logger } from "../utils/logger.js";
import {
  DIVIDER,
  fmtPnlDual,
  fmtPrice,
  fmtQty,
  fmtSolAmount,
  fmtUsdExact,
} from "../utils/format.js";

export const LIVE_CHECK_INTERVAL_MS = 60_000;
export const LIVE_BANNER = "🔴 LIVE — REAL TRANSACTIONS (devnet test SOL, no real value)";

export function solscanDevnetLink(signature: string): string {
  return `https://solscan.io/tx/${signature}?cluster=devnet`;
}

export type LiveNotifyFn = (telegramId: string, text: string) => void | Promise<void>;

export interface LiveServiceDeps {
  db: ZeusDatabase;
  engine: LiveEngine;
  paperEngine: PaperTradingEngine;
  checkDelayMs?: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class LiveService {
  private db: ZeusDatabase;
  private engine: LiveEngine;
  private paperEngine: PaperTradingEngine;
  private checkDelayMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(deps: LiveServiceDeps) {
    this.db = deps.db;
    this.engine = deps.engine;
    this.paperEngine = deps.paperEngine;
    this.checkDelayMs = deps.checkDelayMs ?? 0;
  }

  get engineInstance(): LiveEngine {
    return this.engine;
  }

  /** One check pass over every live position with an ACTIVE risk rule. */
  async checkLiveTriggersOnce(onNotify?: LiveNotifyFn): Promise<{
    positionsChecked: number;
    triggered: number;
    notified: number;
    notifyOnly: number;
  }> {
    const rules = this.engine.getActiveLiveRiskRules();
    const summary = { positionsChecked: 0, triggered: 0, notified: 0, notifyOnly: 0 };
    for (const rule of rules) {
      try {
        summary.positionsChecked += 1;
        const price = await this.engine.currentDevUsdcPriceUsd(rule.telegram_id);
        if (price === null) continue; // no live price — skip, never guess
        const { decision, newHigh } = evaluateRiskRule(rule, rule.entry_price_usd, price);
        if (
          newHigh !== null &&
          rule.trailing_high_price_usd !== null &&
          newHigh > rule.trailing_high_price_usd
        ) {
          this.engine.updateLiveTrailingHigh(rule.id, newHigh);
        }
        if (!decision) continue;

        this.engine.setLiveRuleStatus(rule.id, "triggered", {
          reason: decision.kind,
          priceUsd: price,
        });

        const userId = rule.user_id;
        const autoSell = this.paperEngine.getTradingSettings(userId).auto_sell;
        if (!autoSell) {
          summary.triggered += 1;
          summary.notifyOnly += 1;
          if (onNotify) {
            await onNotify(
              rule.telegram_id,
              formatLiveTriggerNotifyOnlyNotification({
                symbol: rule.symbol ?? "devUSDC",
                kind: decision.kind,
                triggerPriceUsd: decision.triggerPriceUsd,
                currentPriceUsd: price,
                sellPct: decision.sellPct,
              }),
            );
            summary.notified += 1;
          }
          continue;
        }

        try {
          const result = await this.engine.sell({
            telegramId: rule.telegram_id,
            positionId: rule.position_id,
            fractionPct: decision.sellPct,
            idempotencyKey: `live-risk-${rule.id}-${randomUUID()}`,
          });
          summary.triggered += 1;
          if (onNotify) {
            await onNotify(
              rule.telegram_id,
              formatLiveTriggerNotification({
                symbol: rule.symbol ?? "devUSDC",
                kind: decision.kind,
                triggerPriceUsd: decision.triggerPriceUsd,
                exitPriceUsd: result.priceUsdPerToken,
                quantitySold: result.quantitySold,
                realisedPnlUsd: result.realisedPnlUsd,
                remainingQuantity: result.remainingQuantity,
                closed: result.closed,
                txSignature: result.txSignature,
                solLivePriceUsd: result.solPriceUsd > 0 ? result.solPriceUsd : null,
              }),
            );
            summary.notified += 1;
          }
        } catch (err) {
          this.engine.setLiveRuleStatus(rule.id, "active");
          logger.warn({ err, ruleId: rule.id }, "Live risk trigger sell failed — rule re-armed");
        }
      } catch (err) {
        logger.warn({ err, ruleId: rule.id }, "Live risk check failed for one position");
      }
      if (this.checkDelayMs > 0) await sleep(this.checkDelayMs);
    }
    return summary;
  }

  startChecking(onNotify: LiveNotifyFn, intervalMs: number = LIVE_CHECK_INTERVAL_MS): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.checkLiveTriggersOnce(onNotify).catch((err) =>
        logger.error({ err }, "Live risk check run failed"),
      );
    }, intervalMs);
    this.timer.unref?.();
    logger.info({ intervalMs }, "Live risk trigger checks started (devnet, real sells when Auto Sell is ON)");
  }

  stopChecking(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

// --- Formatting (Trojan/Maestro/Photon card style) -----------------------

export function formatLiveMenuText(opts: {
  enabled: boolean;
  killSwitch: boolean;
  wallet: LiveWallet | null;
  solBalance: number | null;
  devUsdcBalance: number | null;
  solPriceUsd: number | null;
}): string {
  const lines = [
    `⚡ ZEUS TERMINAL`,
    `🔴 LIVE TRADING  —  Devnet`,
    DIVIDER,
    ``,
    LIVE_BANNER,
    ``,
    `Live trading uses REAL on-chain transactions`,
    `on Solana devnet with worthless test SOL.`,
    `Mainnet is OFF — no real money can move.`,
    ``,
    `Status: ${opts.killSwitch ? "⛔ KILL SWITCH ON" : opts.enabled ? "🟢 ENABLED (devnet)" : "🔴 DISABLED"}`,
    ``,
  ];
  if (opts.wallet) {
    lines.push(
      `👛 Live wallet (devnet)`,
      `${opts.wallet.publicAddress}`,
      `SOL: ${opts.solBalance === null ? "UNKNOWN" : fmtSolAmount(opts.solBalance)}${opts.solPriceUsd ? `  (~${fmtUsdExact(opts.solBalance === null ? 0 : opts.solBalance * opts.solPriceUsd)})` : ""}`,
      `devUSDC: ${opts.devUsdcBalance === null ? "UNKNOWN" : fmtQty(opts.devUsdcBalance)}`,
      ``,
    );
  } else {
    lines.push(`No live wallet yet — enable Live Trading`, `to create a devnet wallet.`, ``);
  }
  lines.push(
    `Limits: max position $${MAX_LIVE_POSITION_USD} • max ${MAX_OPEN_LIVE_POSITIONS} open`,
    `• max $${MAX_DAILY_LIVE_SPEND_USD} spent per day • max slippage 1%`,
    ``,
    `Pair: SOL / devUSDC only — the only verified`,
    `devnet pool. Tap below to trade, or fund the`,
    `wallet from the devnet faucet (test SOL).`,
  );
  return lines.join("\n");
}

export function formatLivePortfolioText(opts: {
  positions: LivePosition[];
  currentPriceUsd: number | null;
  solBalance: number | null;
  devUsdcBalance: number | null;
  solPriceUsd: number | null;
}): string {
  const lines = [
    `⚡ ZEUS TERMINAL`,
    `🔴 LIVE PORTFOLIO  —  Devnet`,
    DIVIDER,
    ``,
    LIVE_BANNER,
    ``,
    `Wallet SOL: ${opts.solBalance === null ? "UNKNOWN" : `${fmtSolAmount(opts.solBalance)}${opts.solPriceUsd ? `  (~${fmtUsdExact(opts.solBalance * opts.solPriceUsd)})` : ""}`}`,
    `Wallet devUSDC: ${opts.devUsdcBalance === null ? "UNKNOWN" : fmtQty(opts.devUsdcBalance)}`,
    ``,
  ];
  if (opts.positions.length === 0) {
    lines.push(`No open live positions.`, ``, `Buy devUSDC from the Live menu to open one.`);
    return lines.join("\n");
  }
  for (const p of opts.positions) {
    const current = opts.currentPriceUsd;
    const valueUsd = current !== null ? p.quantity * current : null;
    const pnlUsd = current !== null ? p.quantity * (current - p.avgEntryPriceUsd) : null;
    lines.push(
      `${p.symbol ?? "devUSDC"}`,
      `  Qty: ${fmtQty(p.quantity)}  •  Entry: ${fmtPrice(p.avgEntryPriceUsd)}`,
      `  Now: ${current !== null ? fmtPrice(current) : "UNKNOWN"}  •  Value: ${valueUsd !== null ? fmtUsdExact(valueUsd) : "UNKNOWN"}`,
      `  PnL: ${pnlUsd !== null ? fmtPnlDual(pnlUsd, opts.solPriceUsd) : "UNKNOWN"}`,
      ``,
    );
  }
  return lines.join("\n");
}

export function formatLivePositionsText(
  positions: LivePosition[],
  currentPriceUsd: number | null,
  solPriceUsd: number | null,
): string {
  if (positions.length === 0) {
    return [
      `⚡ ZEUS TERMINAL`,
      `🔴 LIVE POSITIONS  —  Devnet`,
      DIVIDER,
      ``,
      LIVE_BANNER,
      ``,
      `No open live positions.`,
    ].join("\n");
  }
  const lines = [
    `⚡ ZEUS TERMINAL`,
    `🔴 LIVE POSITIONS  —  Devnet`,
    DIVIDER,
    ``,
    LIVE_BANNER,
    ``,
  ];
  for (const p of positions) {
    const current = currentPriceUsd;
    const pnlUsd = current !== null ? p.quantity * (current - p.avgEntryPriceUsd) : null;
    lines.push(
      `${p.symbol ?? "devUSDC"}  •  ${fmtQty(p.quantity)}`,
      `  Entry: ${fmtPrice(p.avgEntryPriceUsd)}  •  Now: ${current !== null ? fmtPrice(current) : "UNKNOWN"}`,
      `  PnL: ${pnlUsd !== null ? fmtPnlDual(pnlUsd, solPriceUsd) : "UNKNOWN"}`,
      `  Tap below to sell or set risk rules.`,
      ``,
    );
  }
  return lines.join("\n");
}

export function formatLiveHistoryText(trades: LiveTrade[], solPriceUsd: number | null): string {
  const lines = [
    `⚡ ZEUS TERMINAL`,
    `🔴 LIVE TRADE HISTORY  —  Devnet`,
    DIVIDER,
    ``,
    LIVE_BANNER,
    ``,
  ];
  if (trades.length === 0) {
    lines.push(`No live trades yet.`, ``, `Your devnet buys and sells will show here.`);
    return lines.join("\n");
  }
  for (const t of trades) {
    lines.push(
      `${t.side === "buy" ? "🟢 BUY" : "🔴 SELL"}  ${t.symbol ?? "devUSDC"}  •  ${fmtQty(t.quantity)}`,
      `  SOL: ${fmtSolAmount(t.solAmount)}${solPriceUsd ? `  (~${fmtUsdExact(t.solAmount * solPriceUsd)})` : ""}`,
      `  ${t.txSignature ? `Tx: ${solscanDevnetLink(t.txSignature)}` : "Tx: —"}`,
      ``,
    );
  }
  return lines.join("\n");
}

export function formatLiveBuyConfirmText(opts: {
  solAmount: number;
  estimatedDevUsdc: number;
  minDevUsdc: number;
  tradeFeeSol: number;
  devUsdcPerSol: number;
  priceUsdPerDevUsdc: number;
  solPriceUsd: number;
  solPriceLive: boolean;
  walletAddress: string;
}): string {
  return [
    `⚡ ZEUS TERMINAL`,
    `🔴 LIVE BUY — CONFIRM  —  Devnet`,
    DIVIDER,
    ``,
    LIVE_BANNER,
    ``,
    `Buy devUSDC with ${fmtSolAmount(opts.solAmount)} SOL`,
    `  (~${fmtUsdExact(opts.solAmount * opts.solPriceUsd)}${opts.solPriceLive ? "" : " — SOL price is a fallback"})`,
    ``,
    `Expected out: ~${fmtQty(opts.estimatedDevUsdc)} devUSDC`,
    `Minimum out:  ${fmtQty(opts.minDevUsdc)} devUSDC (1% slippage)`,
    `Pool fee:     ${fmtSolAmount(opts.tradeFeeSol)} SOL`,
    `Pool price:   ${opts.devUsdcPerSol.toFixed(2)} devUSDC per SOL`,
    `Price:        ${fmtPrice(opts.priceUsdPerDevUsdc)} per devUSDC`,
    ``,
    `Wallet: ${opts.walletAddress}`,
    `Network: devnet (test SOL, no real value)`,
    ``,
    `This sends a REAL on-chain transaction.`,
    `Confirm only if the numbers above are right.`,
  ].join("\n");
}

export function formatLiveBuyReceiptText(r: LiveBuyResult): string {
  const lines = [
    `⚡ ZEUS TERMINAL`,
    `🔴 LIVE BUY EXECUTED  —  Devnet`,
    DIVIDER,
    ``,
    LIVE_BANNER,
    ``,
    `Bought ${fmtQty(r.quantity)} devUSDC`,
    `Spent: ${fmtSolAmount(r.solSpent)} SOL${r.solPriceUsd > 0 ? `  (~${fmtUsdExact(r.solSpent * r.solPriceUsd)}${r.solPriceLive ? "" : " — SOL price is a fallback"})` : ""}`,
    `Price: ${fmtPrice(r.priceUsdPerToken)} per devUSDC`,
    `Pool fee: ${fmtSolAmount(r.feeLamports / 1e9)} SOL`,
    ``,
    `Position: ${fmtQty(r.positionQuantity)} devUSDC`,
    `Avg entry: ${fmtPrice(r.avgEntryPriceUsd)}`,
    ``,
    `Tx: ${solscanDevnetLink(r.txSignature)}`,
    ``,
    r.duplicate ? `⚠️ This is a duplicate of an earlier confirmed buy.` : `Confirmed on devnet.`,
  ];
  return lines.join("\n");
}

export function formatLiveSellReceiptText(r: LiveSellResult): string {
  const lines = [
    `⚡ ZEUS TERMINAL`,
    `🔴 LIVE SELL EXECUTED  —  Devnet`,
    DIVIDER,
    ``,
    LIVE_BANNER,
    ``,
    `Sold ${fmtQty(r.quantitySold)} devUSDC`,
    `Received: ${fmtSolAmount(r.solReceived)} SOL${r.solPriceUsd > 0 ? `  (~${fmtUsdExact(r.solReceived * r.solPriceUsd)}${r.solPriceLive ? "" : " — SOL price is a fallback"})` : ""}`,
    `Exit: ${fmtPrice(r.priceUsdPerToken)} per devUSDC`,
    `Realised PnL: ${fmtPnlDual(r.realisedPnlUsd, r.solPriceUsd > 0 ? r.solPriceUsd : null)}`,
    `Pool fee: ${fmtSolAmount(r.feeLamports / 1e9)} SOL`,
    ``,
    r.closed
      ? `Position closed.`
      : `Remaining: ${fmtQty(r.remainingQuantity)} devUSDC`,
    ``,
    `Tx: ${solscanDevnetLink(r.txSignature)}`,
    ``,
    r.duplicate ? `⚠️ This is a duplicate of an earlier confirmed sell.` : `Confirmed on devnet.`,
  ];
  return lines.join("\n");
}

export interface LiveTriggerNotifyOnlyData {
  symbol: string;
  kind: TriggerKind;
  triggerPriceUsd: number;
  currentPriceUsd: number;
  sellPct: number;
}

export function formatLiveTriggerNotifyOnlyNotification(d: LiveTriggerNotifyOnlyData): string {
  return [
    `⚡ ZEUS TERMINAL`,
    `${triggerLabel(d.kind)}  —  LIVE (devnet) — NOT EXECUTED`,
    DIVIDER,
    ``,
    `${d.symbol}  •  would have sold ${d.sellPct}%`,
    ``,
    `Trigger: ${fmtPrice(d.triggerPriceUsd)}`,
    `Price now: ${fmtPrice(d.currentPriceUsd)}`,
    ``,
    `Auto Sell is OFF — no live sell was made.`,
    `Your live position is unchanged. Turn Auto`,
    `Sell ON in Trading Settings to let risk`,
    `triggers sell automatically (real devnet`,
    `transactions).`,
    ``,
    LIVE_BANNER,
  ].join("\n");
}

export interface LiveTriggerData {
  symbol: string;
  kind: TriggerKind;
  triggerPriceUsd: number;
  exitPriceUsd: number;
  quantitySold: number;
  realisedPnlUsd: number;
  remainingQuantity: number;
  closed: boolean;
  txSignature: string;
  solLivePriceUsd: number | null;
}

export function formatLiveTriggerNotification(d: LiveTriggerData): string {
  return [
    `⚡ ZEUS TERMINAL`,
    `${triggerLabel(d.kind)}  —  LIVE (devnet) — EXECUTED`,
    DIVIDER,
    ``,
    `${d.symbol}  •  sold ${fmtQty(d.quantitySold)}`,
    ``,
    `Trigger: ${fmtPrice(d.triggerPriceUsd)}`,
    `Exit:    ${fmtPrice(d.exitPriceUsd)}`,
    `Realised PnL: ${fmtPnlDual(d.realisedPnlUsd, d.solLivePriceUsd)}`,
    ``,
    d.closed ? `Position closed.` : `Remaining: ${fmtQty(d.remainingQuantity)} ${d.symbol}`,
    ``,
    `Tx: ${solscanDevnetLink(d.txSignature)}`,
    ``,
    LIVE_BANNER,
  ].join("\n");
}
