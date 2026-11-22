/**
 * Phase 6 — Risk Management service.
 * Owns the trigger-check poll loop (every 60s, one position at a time):
 * fetch the live price for each open position that has an ACTIVE risk
 * rule, evaluate stop loss / trailing stop / take profit, and execute a
 * SIMULATED paper sell when a rule fires — then notify the owner in
 * Telegram. Triggers are checked on price polls, NOT guaranteed fills:
 * a price can gap past a trigger between polls, and the fill uses the
 * price at check time. Paper only — no live trading, no real money.
 *
 * A rule fires at most once: it is marked 'triggered' BEFORE the sell
 * executes, and reverted to 'active' if the sell fails, so a crash or
 * a failed sell cannot double-fire it and a failed sell can retry.
 */
import { randomUUID } from "node:crypto";
import type { ZeusDatabase } from "../db/index.js";
import { PaperTradingEngine } from "../trading/paperEngine.js";
import {
  evaluateRiskRule,
  triggerLabel,
  type PositionRiskRule,
  type RiskSettings,
  type TriggerKind,
} from "../trading/risk.js";
import type { MarketDataProvider } from "../providers/dexscreener.js";
import { logger } from "../utils/logger.js";
import {
  DIVIDER,
  fmtPnlDual,
  fmtPrice,
  fmtQty,
  fmtSolAmount,
  fmtSolWithUsd,
  fmtUsdExact,
  fmtUsdWithSol,
  usdToSol,
} from "../utils/format.js";

export const RISK_CHECK_INTERVAL_MS = 30_000; // Scalping: exits checked every 30s so a fired rule sells (or notifies) fast.

export interface RiskCheckSummary {
  positionsChecked: number;
  triggered: number;
  notified: number;
  /** Rules that fired but only notified (manual position with Auto Sell OFF, or agent position with both Auto Trading and Auto Sell OFF) — no sell. */
  notifyOnly: number;
}

export type RiskNotifyFn = (telegramId: string, text: string) => void | Promise<void>;

export interface RiskServiceDeps {
  db: ZeusDatabase;
  market: MarketDataProvider | null;
  engine: PaperTradingEngine;
  /** Fallback SOL price (USD) for trade math when the live rate fails. */
  solPriceFallbackUsd?: number;
  /** Delay between positions in a check run (0 in tests). */
  checkDelayMs?: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class RiskService {
  private db: ZeusDatabase;
  private market: MarketDataProvider | null;
  private engine: PaperTradingEngine;
  private solFallback: number;
  private checkDelayMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(deps: RiskServiceDeps) {
    this.db = deps.db;
    this.market = deps.market;
    this.engine = deps.engine;
    this.solFallback = deps.solPriceFallbackUsd ?? 150;
    this.checkDelayMs = deps.checkDelayMs ?? 0;
  }

  getRiskSettings(telegramId: string): RiskSettings {
    const userId = this.engine.ensureUser(telegramId);
    return this.engine.getRiskSettings(userId);
  }

  setRiskSettings(telegramId: string, patch: Partial<RiskSettings>): RiskSettings {
    const userId = this.engine.ensureUser(telegramId);
    return this.engine.setRiskSettings(userId, patch);
  }

  getPositionRule(telegramId: string, positionId: number): PositionRiskRule | null {
    const userId = this.engine.ensureUser(telegramId);
    const pos = this.engine.getPositionById(userId, positionId);
    if (!pos) return null;
    return this.engine.getPositionRiskRule(positionId);
  }

  setPositionRule(
    telegramId: string,
    positionId: number,
    input: Parameters<PaperTradingEngine["setPositionRiskRule"]>[2],
  ): PositionRiskRule | null {
    const userId = this.engine.ensureUser(telegramId);
    return this.engine.setPositionRiskRule(userId, positionId, input);
  }

  /** A position the Auto Trading Agent opened (its opening buy trade has source 'agent'). */
  private isAgentPosition(positionId: number): boolean {
    const row = this.db
      .prepare(`SELECT source FROM trades WHERE position_id = ? AND side = 'buy' ORDER BY id ASC LIMIT 1`)
      .get(positionId) as { source: string } | undefined;
    return row?.source === "agent";
  }

  /** Whether the owner currently has Auto Trading switched ON. */
  private isAgentEnabled(telegramId: string): boolean {
    const row = this.db
      .prepare(`SELECT enabled FROM agent_settings WHERE telegram_id = ?`)
      .get(telegramId) as { enabled: number } | undefined;
    return row?.enabled === 1;
  }
  async checkOnce(onNotify?: RiskNotifyFn): Promise<RiskCheckSummary> {
    const rules = this.engine.getActiveRiskRules();
    const summary: RiskCheckSummary = { positionsChecked: 0, triggered: 0, notified: 0, notifyOnly: 0 };
    const priceCache = new Map<string, number | null>();
    let solLive: number | null = null;
    try {
      const live = await this.market?.getSolPriceUsd();
      solLive = live && live > 0 ? live : null;
    } catch {
      solLive = null;
    }
    const solForMath = solLive ?? this.solFallback;

    for (const rule of rules) {
      try {
        summary.positionsChecked += 1;
        let price = priceCache.get(rule.mint_address);
        if (price === undefined) {
          price = null;
          try {
            const pair = await this.market?.getPairByMint(rule.mint_address);
            if (pair && pair.priceUsd > 0) price = pair.priceUsd;
          } catch {
            price = null;
          }
          priceCache.set(rule.mint_address, price);
        }
        if (price === null) continue; // no live price — skip, never guess
        const { decision, newHigh } = evaluateRiskRule(rule, rule.entry_price_usd, price);
        // Ratchet the trailing high up (never down) even when nothing fires.
        if (newHigh !== null && rule.trailing_high_price_usd !== null && newHigh > rule.trailing_high_price_usd) {
          this.engine.updateTrailingHigh(rule.id, newHigh);
        }
        if (!decision) continue;

        // Mark triggered FIRST (at-most-once), revert if the sell fails.
        this.engine.setRuleStatus(rule.id, "triggered", {
          reason: decision.kind,
          priceUsd: price,
        });

        // Who decides whether this trigger SELLS or only notifies?
        // Auto Trading ON means the agent owns its exits: an agent
        // position sells automatically while the agent is ON, whatever
        // the Auto Sell switch says — turning Auto Trading on IS the
        // permission to buy AND sell autonomously. The Auto Sell switch
        // only governs MANUAL positions, and agent positions once Auto
        // Trading is OFF (then they are manual positions like any other).
        const agentOwnsExit =
          this.isAgentPosition(rule.position_id) && this.isAgentEnabled(rule.telegram_id);
        const autoSell = this.engine.getTradingSettings(rule.user_id).auto_sell;
        if (!agentOwnsExit && !autoSell) {
          summary.triggered += 1;
          summary.notifyOnly += 1;
          if (onNotify) {
            await onNotify(
              rule.telegram_id,
              formatRiskTriggerNotifyOnlyNotification({
                symbol: rule.symbol ?? rule.mint_address.slice(0, 8),
                kind: decision.kind,
                triggerPriceUsd: decision.triggerPriceUsd,
                currentPriceUsd: price,
                sellPct: decision.sellPct,
                agentPosition: this.isAgentPosition(rule.position_id),
              }),
            );
            summary.notified += 1;
          }
          continue;
        }

        try {
          const userId = rule.user_id;
          const result = this.engine.sell({
            userId,
            positionId: rule.position_id,
            fractionPct: decision.sellPct,
            priceUsd: price,
            solPriceUsd: solForMath,
            idempotencyKey: `risk-${rule.id}-${randomUUID()}`,
          });
          summary.triggered += 1;
          if (onNotify) {
            await onNotify(
              rule.telegram_id,
              formatRiskTriggerNotification({
                symbol: rule.symbol ?? rule.mint_address.slice(0, 8),
                kind: decision.kind,
                triggerPriceUsd: decision.triggerPriceUsd,
                exitPriceUsd: result.effectivePriceUsd,
                quantitySold: result.quantitySold,
                realisedPnlUsd: result.realisedPnlUsd,
                remainingQuantity: result.remainingQuantity,
                closed: result.closed,
                solLivePriceUsd: solLive,
              }),
            );
            summary.notified += 1;
          }
        } catch (err) {
          this.engine.setRuleStatus(rule.id, "active");
          logger.warn({ err, ruleId: rule.id }, "Risk trigger sell failed — rule re-armed");
        }
      } catch (err) {
        logger.warn({ err, ruleId: rule.id }, "Risk check failed for one position");
      }
      if (this.checkDelayMs > 0) await sleep(this.checkDelayMs);
    }
    return summary;
  }

  startChecking(onNotify: RiskNotifyFn, intervalMs: number = RISK_CHECK_INTERVAL_MS): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.checkOnce(onNotify).catch((err) => logger.error({ err }, "Risk check run failed"));
    }, intervalMs);
    this.timer.unref?.();
    logger.info({ intervalMs }, "Risk trigger checks started (paper, simulated)");
  }

  stopChecking(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

// --- Formatting (Trojan/Maestro/Photon card style) -----------------------

export function formatRiskSettingsText(
  s: RiskSettings,
  solPriceUsd: number | null,
): string {
  const usdLine = (label: string, v: number) =>
    v > 0
      ? `${label}: ${fmtUsdWithSol(v, solPriceUsd)}`
      : `${label}: OFF (unlimited)`;
  const lines = [
    `⚡ ZEUS TERMINAL`,
    `⚙️ TRADING SETTINGS  —  Risk Management`,
    DIVIDER,
    ``,
    `Paper Trading only. These limits are enforced`,
    `BEFORE a paper buy — a trade that would breach`,
    `one is rejected, never silently allowed.`,
    ``,
    usdLine(`Max position size`, s.max_position_size_usd),
    `Max open positions: ${s.max_open_positions > 0 ? s.max_open_positions : "OFF (unlimited)"}`,
    `Max exposure: ${s.max_exposure_pct}% of portfolio`,
    usdLine(`Daily loss limit`, s.daily_loss_limit_usd),
    usdLine(`Per-trade risk`, s.per_trade_risk_usd),
    `Max slippage: ${(s.max_slippage_bps / 100).toFixed(1)}%`,
    `Max fee: ${(s.max_fee_bps / 100).toFixed(1)}% (simulated)`,
    ``,
    `Per-trade risk = the USD you put at risk on one`,
    `trade. With a stop loss set, it is the amount ×`,
    `stop-loss %; without one, it is the full amount.`,
    `Daily loss is realised PnL from sells today (UTC).`,
    ``,
    `Tap a setting below to change it.`,
  ];
  return lines.join("\n");
}

export function formatPositionRiskText(
  symbol: string,
  entryPriceUsd: number,
  rule: PositionRiskRule | null,
): string {
  const lines = [
    `⚡ ZEUS TERMINAL`,
    `🛡️ RISK RULES  —  ${symbol}`,
    DIVIDER,
    ``,
    `Entry: ${fmtPrice(entryPriceUsd)}`,
    ``,
    `Stop loss: ${rule?.stop_loss_pct !== null && rule?.stop_loss_pct !== undefined ? `${rule.stop_loss_pct}%  (sells at ${fmtPrice(rule.stop_loss_price)})` : "OFF"}`,
    `Take profit: ${rule?.take_profit_pct !== null && rule?.take_profit_pct !== undefined ? `${rule.take_profit_pct}%  (sells ${rule.take_profit_sell_pct}% at ${fmtPrice(rule.take_profit_price)})` : "OFF"}`,
    `Trailing stop: ${rule?.trailing_stop_pct !== null && rule?.trailing_stop_pct !== undefined ? `${rule.trailing_stop_pct}% below the highest price seen` : "OFF"}`,
    ``,
    `Rules are checked every 60 seconds on the live`,
    `price. A triggered rule sells as a SIMULATED`,
    `paper trade — not a guaranteed fill. A price`,
    `can move past a trigger between checks.`,
    ``,
    rule?.status === "triggered"
      ? `⚠️ This rule already fired (${rule.triggered_reason ?? "triggered"}). Set new rules to re-arm.`
      : `Tap below to set or change a rule.`,
  ];
  return lines.join("\n");
}

export interface RiskTriggerData {
  symbol: string;
  kind: TriggerKind;
  triggerPriceUsd: number;
  exitPriceUsd: number;
  quantitySold: number;
  realisedPnlUsd: number;
  remainingQuantity: number;
  closed: boolean;
  /** Live-only SOL rate; null → the SOL side is UNKNOWN. */
  solLivePriceUsd: number | null;
}

export interface RiskTriggerNotifyOnlyData {
  symbol: string;
  kind: TriggerKind;
  triggerPriceUsd: number;
  currentPriceUsd: number;
  sellPct: number;
  /** True when the unfired position was opened by the Auto Trading Agent (agent now OFF). */
  agentPosition?: boolean;
}

/** Telegram alert when a risk rule fires but nothing sells: the rule
 * fired once and the position was NOT sold — notify only. That happens
 * for manual positions while Auto Sell is OFF, and for agent positions
 * while BOTH Auto Trading and Auto Sell are OFF. */
export function formatRiskTriggerNotifyOnlyNotification(d: RiskTriggerNotifyOnlyData): string {
  const lines = [
    `⚡ ZEUS TERMINAL`,
    `${triggerLabel(d.kind)}  —  Paper (simulated) — NOT EXECUTED`,
    DIVIDER,
    ``,
    `${d.symbol}  •  would have sold ${d.sellPct}%`,
    ``,
    `Trigger: ${fmtPrice(d.triggerPriceUsd)}`,
    `Price now: ${fmtPrice(d.currentPriceUsd)}`,
    ``,
    ...(d.agentPosition
      ? [
          `Auto Trading is OFF and Auto Sell is OFF —`,
          `no simulated sell was made. Your position is`,
          `unchanged. Turn Auto Trading back ON (or Auto`,
          `Sell ON in Trading Settings) to let risk`,
          `triggers sell automatically.`,
        ]
      : [
          `Auto Sell is OFF — no simulated sell was made.`,
          `Your position is unchanged. Turn Auto Sell ON`,
          `in Trading Settings to let risk triggers sell`,
          `automatically.`,
        ]),
    ``,
    `Simulated paper trigger, checked on price polls`,
    `every 30s — NOT a guaranteed fill. No real`,
    `transaction was sent.`,
  ];
  return lines.join("\n");
}

/** Telegram alert when a risk rule fires and a simulated paper sell ran. */
export function formatRiskTriggerNotification(d: RiskTriggerData): string {
  const lines = [
    `⚡ ZEUS TERMINAL`,
    `${triggerLabel(d.kind)}  —  Paper (simulated)`,
    DIVIDER,
    ``,
    `${d.symbol}  •  sold ${fmtQty(d.quantitySold)}`,
    ``,
    `Trigger: ${fmtPrice(d.triggerPriceUsd)}`,
    `Exit:    ${fmtPrice(d.exitPriceUsd)}`,
    `Realised PnL: ${fmtPnlDual(d.realisedPnlUsd, d.solLivePriceUsd)}`,
    ``,
    d.closed
      ? `Position closed.`
      : `Remaining: ${fmtQty(d.remainingQuantity)} ${d.symbol}`,
    ``,
    `Simulated paper trigger, checked on price polls`,
    `every 60s — NOT a guaranteed fill. No real`,
    `transaction was sent.`,
  ];
  return lines.join("\n");
}

/** Small helpers for the settings buttons. */
export function riskFieldLabel(field: keyof RiskSettings): string {
  switch (field) {
    case "max_position_size_usd":
      return "Max position size";
    case "max_open_positions":
      return "Max open positions";
    case "max_exposure_pct":
      return "Max exposure";
    case "daily_loss_limit_usd":
      return "Daily loss limit";
    case "per_trade_risk_usd":
      return "Per-trade risk";
    case "max_slippage_bps":
      return "Max slippage";
    case "max_fee_bps":
      return "Max fee";
  }
}

export function riskFieldValueLabel(field: keyof RiskSettings, v: number): string {
  if (field === "max_open_positions") return v > 0 ? `${v} positions` : "OFF";
  if (field === "max_exposure_pct") return `${v}%`;
  if (field === "max_slippage_bps" || field === "max_fee_bps") return `${(v / 100).toFixed(1)}%`;
  return v > 0 ? fmtUsdExact(v) : "OFF";
}
