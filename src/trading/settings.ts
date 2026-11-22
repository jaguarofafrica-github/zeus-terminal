/**
 * Trojan-style Trading Settings — types, defaults and validation.
 * Paper ONLY. Priority fee / tip / speed are simulated display values:
 * the paper engine never charges them and never sends a real transaction.
 * MEV Protect is a stored flag only, shown as "simulated — no effect on
 * paper fills", never claimed as real protection.
 */

export type TradeSpeed = "fast" | "turbo" | "eco";
export type UiMode = "simple" | "advanced";

/** Buy-amount presets offered in Trading Settings and in the Buy flow. */
export const BUY_AMOUNT_PRESETS_SOL = [0.1, 0.5, 1, 2, 5, 10] as const;

/** Simulated priority-fee preset per speed (SOL). */
export const SPEED_PRIORITY_FEE_SOL: Record<TradeSpeed, number> = {
  fast: 0.0015,
  turbo: 0.003,
  eco: 0.0005,
};

export const SPEED_LABEL: Record<TradeSpeed, string> = {
  fast: "Fast",
  turbo: "Turbo",
  eco: "Eco",
};

export const MAX_PRIORITY_FEE_SOL = 0.1;
export const MAX_TIP_SOL = 0.1;
/** Slippage settings are stored in basis points; 500 bps = 5% is the max. */
export const MAX_SLIPPAGE_BPS = 500;

export interface TradingSettings {
  speed: TradeSpeed;
  priority_fee_sol: number;
  tip_sol: number;
  default_buy_amount_sol: number;
  buy_slippage_bps: number;
  sell_slippage_bps: number;
  confirm_trades: boolean;
  pnl_cards: boolean;
  chart_previews: boolean;
  sell_protection: boolean;
  mev_protect: boolean;
  auto_buy: boolean;
  auto_sell: boolean;
  ui_mode: UiMode;
}

export const DEFAULT_TRADING_SETTINGS: TradingSettings = {
  speed: "fast",
  priority_fee_sol: 0.0015,
  tip_sol: 0.0015,
  default_buy_amount_sol: 0.5,
  buy_slippage_bps: 50,
  sell_slippage_bps: 50,
  confirm_trades: true,
  pnl_cards: true,
  chart_previews: true,
  sell_protection: true,
  mev_protect: false,
  auto_buy: false,
  auto_sell: false,
  ui_mode: "simple",
};

/** Toggle fields — the ones the settings screen flips with one tap. */
export type TradingSettingsToggle =
  | "confirm_trades"
  | "pnl_cards"
  | "chart_previews"
  | "sell_protection"
  | "mev_protect"
  | "auto_buy"
  | "auto_sell";

export const TOGGLE_FIELDS: TradingSettingsToggle[] = [
  "confirm_trades",
  "pnl_cards",
  "chart_previews",
  "sell_protection",
  "mev_protect",
  "auto_buy",
  "auto_sell",
];

export class InvalidSettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidSettingsError";
  }
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

/** Validate a partial settings patch. Throws InvalidSettingsError with a
 * plain-language message on the first bad field. Only given fields are
 * checked, so a patch can change one setting at a time. */
export function validateTradingSettings(patch: Partial<TradingSettings>): void {
  if (patch.speed !== undefined && patch.speed !== "fast" && patch.speed !== "turbo" && patch.speed !== "eco") {
    throw new InvalidSettingsError("Speed must be Fast, Turbo or Eco.");
  }
  if (patch.ui_mode !== undefined && patch.ui_mode !== "simple" && patch.ui_mode !== "advanced") {
    throw new InvalidSettingsError("Mode must be Simple or Advanced.");
  }
  if (patch.priority_fee_sol !== undefined) {
    if (!isFiniteNumber(patch.priority_fee_sol) || patch.priority_fee_sol < 0 || patch.priority_fee_sol > MAX_PRIORITY_FEE_SOL) {
      throw new InvalidSettingsError(
        `Priority fee must be a number between 0 and ${MAX_PRIORITY_FEE_SOL} SOL.`,
      );
    }
  }
  if (patch.tip_sol !== undefined) {
    if (!isFiniteNumber(patch.tip_sol) || patch.tip_sol < 0 || patch.tip_sol > MAX_TIP_SOL) {
      throw new InvalidSettingsError(`Tip must be a number between 0 and ${MAX_TIP_SOL} SOL.`);
    }
  }
  if (patch.default_buy_amount_sol !== undefined) {
    if (
      !isFiniteNumber(patch.default_buy_amount_sol) ||
      !(BUY_AMOUNT_PRESETS_SOL as readonly number[]).includes(patch.default_buy_amount_sol)
    ) {
      throw new InvalidSettingsError(
        `Default buy amount must be one of ${BUY_AMOUNT_PRESETS_SOL.join(" / ")} SOL.`,
      );
    }
  }
  for (const field of ["buy_slippage_bps", "sell_slippage_bps"] as const) {
    const v = patch[field];
    if (v !== undefined) {
      if (!isFiniteNumber(v) || !Number.isInteger(v) || v < 0 || v > MAX_SLIPPAGE_BPS) {
        throw new InvalidSettingsError(
          `${field === "buy_slippage_bps" ? "Buy" : "Sell"} slippage must be a whole number between 0% and ${MAX_SLIPPAGE_BPS / 100}%.`,
        );
      }
    }
  }
  for (const field of TOGGLE_FIELDS) {
    if (patch[field] !== undefined && typeof patch[field] !== "boolean") {
      throw new InvalidSettingsError(`${field} must be on or off.`);
    }
  }
}

/**
 * Apply a patch: validate it, and when the speed changes without an
 * explicit priority fee, fill the fee in from the speed preset.
 * Returns a new patch object (the input is not mutated).
 */
export function normalizeTradingSettingsPatch(
  patch: Partial<TradingSettings>,
): Partial<TradingSettings> {
  validateTradingSettings(patch);
  const out = { ...patch };
  if (out.speed !== undefined && out.priority_fee_sol === undefined) {
    out.priority_fee_sol = SPEED_PRIORITY_FEE_SOL[out.speed];
  }
  return out;
}

/**
 * Effective simulated slippage for a trade: the user's setting caps the
 * engine default — a setting above the default changes nothing, a setting
 * below it tightens the fill. The Phase 6 account max-slippage cap is
 * enforced separately, on top, when the trade is executed.
 */
export function effectiveSlippageBps(
  settings: TradingSettings,
  side: "buy" | "sell",
  engineDefaultBps: number,
): number {
  const cap = side === "buy" ? settings.buy_slippage_bps : settings.sell_slippage_bps;
  return Math.min(engineDefaultBps, cap);
}
