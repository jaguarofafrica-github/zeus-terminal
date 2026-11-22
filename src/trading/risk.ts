/**
 * Phase 6 — Advanced Risk Management: pure logic, no DB, no I/O.
 * Stop loss / take profit (incl. partial) / trailing stop evaluation,
 * account-limit validation, and the RiskLimitError thrown when a paper
 * buy would breach a limit. All trigger evaluation is SIMULATED paper
 * behaviour, checked on price polls — never a guaranteed fill.
 */

export class RiskLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RiskLimitError";
  }
}

/** Per-user account limits. 0 = off (unlimited) for the USD/count limits;
 * max_exposure_pct 100 = no effective cap. */
export interface RiskSettings {
  max_position_size_usd: number;
  max_open_positions: number;
  max_exposure_pct: number;
  daily_loss_limit_usd: number;
  per_trade_risk_usd: number;
  max_slippage_bps: number;
  max_fee_bps: number;
}

export const DEFAULT_RISK_SETTINGS: RiskSettings = {
  max_position_size_usd: 500,
  max_open_positions: 5,
  max_exposure_pct: 80,
  daily_loss_limit_usd: 100,
  // Default = the max position size: with no stop loss the whole amount
  // is at risk, so a tighter default would block ordinary buys (e.g. a
  // 1 SOL buy at $150). Tighten it in Trading Settings to cap risk.
  per_trade_risk_usd: 500,
  max_slippage_bps: 100, // 1%
  max_fee_bps: 100, // 1%
};

/** A rule set attached to one open position. Null pct = that rule is off. */
export interface PositionRiskRule {
  id: number;
  position_id: number;
  user_id: number;
  stop_loss_pct: number | null;
  stop_loss_price: number | null;
  take_profit_pct: number | null;
  take_profit_price: number | null;
  take_profit_sell_pct: number;
  trailing_stop_pct: number | null;
  trailing_high_price_usd: number | null;
  status: "active" | "triggered" | "cancelled";
  triggered_reason: string | null;
  triggered_price_usd: number | null;
  triggered_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface PositionRiskInput {
  stopLossPct?: number | null;
  takeProfitPct?: number | null;
  /** % of the position sold when take-profit triggers (default 100). */
  takeProfitSellPct?: number | null;
  trailingStopPct?: number | null;
}

export type TriggerKind = "stop_loss" | "take_profit" | "trailing_stop";

export interface TriggerDecision {
  kind: TriggerKind;
  /** % of the position to sell (100 = full exit). */
  sellPct: number;
  triggerPriceUsd: number;
}

export function triggerLabel(kind: TriggerKind): string {
  if (kind === "stop_loss") return "🛑 STOP LOSS";
  if (kind === "trailing_stop") return "🛑 TRAILING STOP";
  return "🎯 TAKE PROFIT";
}

/** Price at which a %-move rule triggers, from the entry price. */
export function triggerPriceFor(entryPriceUsd: number, pct: number, direction: "down" | "up"): number {
  return direction === "down" ? entryPriceUsd * (1 - pct / 100) : entryPriceUsd * (1 + pct / 100);
}

export function validateRiskSettings(patch: Partial<RiskSettings>): void {
  const check = (name: string, v: number | undefined, min: number, max: number, integer = false) => {
    if (v === undefined) return;
    if (!Number.isFinite(v) || v < min || v > max) {
      throw new RiskLimitError(`${name} must be between ${min} and ${max}.`);
    }
    if (integer && !Number.isInteger(v)) {
      throw new RiskLimitError(`${name} must be a whole number.`);
    }
  };
  check("Max position size (USD)", patch.max_position_size_usd, 0, 1_000_000);
  check("Max open positions", patch.max_open_positions, 0, 100, true);
  check("Max exposure (%)", patch.max_exposure_pct, 10, 100);
  check("Daily loss limit (USD)", patch.daily_loss_limit_usd, 0, 1_000_000);
  check("Per-trade risk (USD)", patch.per_trade_risk_usd, 0, 1_000_000);
  check("Max slippage (bps)", patch.max_slippage_bps, 0, 5000, true);
  check("Max fee (bps)", patch.max_fee_bps, 0, 1000, true);
}

export function validatePositionRiskInput(input: PositionRiskInput): void {
  const check = (name: string, v: number | null | undefined, min: number, max: number) => {
    if (v === null || v === undefined) return;
    if (!Number.isFinite(v) || v < min || v > max) {
      throw new RiskLimitError(`${name} must be between ${min}% and ${max}%.`);
    }
  };
  check("Stop loss", input.stopLossPct, 1, 90);
  check("Take profit", input.takeProfitPct, 1, 1000);
  check("Take-profit sell %", input.takeProfitSellPct, 5, 100);
  check("Trailing stop", input.trailingStopPct, 1, 90);
}

/**
 * Evaluate one position's risk rules at the current live price.
 * Priority: stop loss first (protect capital), then trailing stop,
 * then take profit. Returns the decision plus the new trailing high
 * (ratchets up only — never down) when a trailing rule is set.
 */
export function evaluateRiskRule(
  rule: Pick<
    PositionRiskRule,
    "stop_loss_pct" | "take_profit_pct" | "take_profit_sell_pct" | "trailing_stop_pct" | "trailing_high_price_usd"
  >,
  entryPriceUsd: number,
  currentPriceUsd: number,
): { decision: TriggerDecision | null; newHigh: number | null } {
  const newHigh =
    rule.trailing_stop_pct !== null && rule.trailing_stop_pct !== undefined
      ? Math.max(rule.trailing_high_price_usd ?? entryPriceUsd, currentPriceUsd)
      : null;

  if (rule.stop_loss_pct !== null && rule.stop_loss_pct !== undefined) {
    const trigger = triggerPriceFor(entryPriceUsd, rule.stop_loss_pct, "down");
    if (currentPriceUsd <= trigger) {
      return { decision: { kind: "stop_loss", sellPct: 100, triggerPriceUsd: trigger }, newHigh };
    }
  }
  if (rule.trailing_stop_pct !== null && rule.trailing_stop_pct !== undefined && newHigh !== null) {
    const trigger = newHigh * (1 - rule.trailing_stop_pct / 100);
    if (currentPriceUsd <= trigger) {
      return { decision: { kind: "trailing_stop", sellPct: 100, triggerPriceUsd: trigger }, newHigh };
    }
  }
  if (rule.take_profit_pct !== null && rule.take_profit_pct !== undefined) {
    const trigger = triggerPriceFor(entryPriceUsd, rule.take_profit_pct, "up");
    if (currentPriceUsd >= trigger) {
      return {
        decision: { kind: "take_profit", sellPct: rule.take_profit_sell_pct ?? 100, triggerPriceUsd: trigger },
        newHigh,
      };
    }
  }
  return { decision: null, newHigh };
}

/**
 * Pure account-limit check for a proposed paper buy. Throws RiskLimitError
 * with a plain-language message when a limit would be breached.
 * exposureAfterPct is the positions share of total portfolio value AFTER
 * the buy (positions cost + amount, over cash + positions cost).
 */
export function checkBuyLimits(args: {
  settings: RiskSettings;
  amountUsd: number;
  /** USD actually at risk on this trade (amount × stop-loss % when a
   * stop loss is set, otherwise the full amount). */
  riskUsd: number;
  openPositionCount: number;
  /** True when the buy adds to an existing open position for the same
   * mint + funding currency (no new position is opened). */
  addsToExistingPosition: boolean;
  exposureAfterPct: number;
  /** Realised PnL (USD) from sells so far today (UTC). Negative = loss. */
  realisedPnlTodayUsd: number;
  feeBps: number;
  slippageBps: number;
}): void {
  const s = args.settings;
  if (s.max_fee_bps > 0 && args.feeBps > s.max_fee_bps) {
    throw new RiskLimitError(
      `Fee limit: this trade would use ${args.feeBps} bps in fees, over your max of ${s.max_fee_bps} bps.`,
    );
  }
  if (s.max_slippage_bps > 0 && args.slippageBps > s.max_slippage_bps) {
    throw new RiskLimitError(
      `Slippage limit: this trade would use ${args.slippageBps} bps in slippage, over your max of ${s.max_slippage_bps} bps.`,
    );
  }
  if (s.max_position_size_usd > 0 && args.amountUsd > s.max_position_size_usd) {
    throw new RiskLimitError(
      `Position size limit: $${args.amountUsd.toFixed(2)} is over your max position size of $${s.max_position_size_usd.toFixed(2)} per trade.`,
    );
  }
  if (s.per_trade_risk_usd > 0 && args.riskUsd > s.per_trade_risk_usd) {
    throw new RiskLimitError(
      `Per-trade risk limit: $${args.riskUsd.toFixed(2)} at risk is over your max of $${s.per_trade_risk_usd.toFixed(2)} per trade.`,
    );
  }
  if (s.max_open_positions > 0 && !args.addsToExistingPosition && args.openPositionCount >= s.max_open_positions) {
    throw new RiskLimitError(
      `Open position limit: you already have ${args.openPositionCount} open positions (max ${s.max_open_positions}). Close one first.`,
    );
  }
  if (s.max_exposure_pct > 0 && s.max_exposure_pct < 100 && args.exposureAfterPct > s.max_exposure_pct) {
    throw new RiskLimitError(
      `Exposure limit: this buy would put ${args.exposureAfterPct.toFixed(1)}% of your portfolio in open positions, over your max of ${s.max_exposure_pct}%.`,
    );
  }
  if (s.daily_loss_limit_usd > 0 && args.realisedPnlTodayUsd <= -s.daily_loss_limit_usd) {
    throw new RiskLimitError(
      `Daily loss limit reached: you are down $${Math.abs(args.realisedPnlTodayUsd).toFixed(2)} today (limit $${s.daily_loss_limit_usd.toFixed(2)}). No new buys until tomorrow (UTC).`,
    );
  }
}
